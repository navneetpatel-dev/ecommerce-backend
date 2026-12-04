import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import { QueryTypes } from 'sequelize';
import { sequelize } from '@database/models';
import { AuditLog } from '@database/models/auditLog.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { CategoryAttribute } from '@database/models/categoryAttribute.model';
import { notificationsService } from '@modules/notifications/notifications.service';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
const gate = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};
async function waitForDatabaseLock(pattern: string) {
  for (let i = 0; i < 100; i++) {
    const [result] = await rows<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE :pattern`,
      { pattern },
    );
    if (result!.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail('The request did not reach the controlled database lock');
}

describe('second Products review regressions', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });
  afterEach(() => mock.restoreAll());
  beforeEach(() => {
    mock.method(notificationsService, 'enqueue', async () => ({ id: 'local-regression' }) as never);
  });

  it('lets Super Admin pause and resume a seller listing while restricting other sellers', async () => {
    const product = await world.liveProduct(world.a);
    const path = `/products/${product.id}`;
    const denied = await world.call('POST', `${path}/pause`, world.b.owner);
    assert.equal(denied.status, 403, denied.text);
    const pause = await world.call('POST', `${path}/pause`, world.admin);
    assert.equal(pause.status, 200, pause.text);
    const paused = await rows<{ status: string }>('SELECT status FROM products WHERE id=:id', { id: product.id });
    assert.equal(paused[0]?.status, 'PAUSED');
    const resume = await world.call('POST', `${path}/resume`, world.admin);
    assert.equal(resume.status, 200, resume.text);
    const live = await rows<{ status: string }>('SELECT status FROM products WHERE id=:id', { id: product.id });
    assert.equal(live[0]?.status, 'LIVE');
  });

  it('can opt into the seller pricing review when changing a variant as Super Admin', async () => {
    const product = await world.liveProduct(world.a);
    const result = await world.call('PATCH', `/products/variants/${product.variantId}`, world.admin, {
      price: 95,
      changeReason: 'Seller requested a price review',
      sendForReview: true,
    });
    assert.equal(result.status, 200, result.text);
    const current = await rows<{ status: string }>('SELECT status FROM products WHERE id=:id', { id: product.id });
    assert.equal(current[0]?.status, 'PENDING_APPROVAL');
  });

  it('search preserves all options, including an out-of-stock first option', async () => {
    const product = await world.liveProduct(world.a, { stock: 0 });
    const added = await world.call('POST', `/products/${product.id}/variants`, world.a.owner, {
      sku: `BLUE-${unique()}`,
      price: 120,
      stock: 5,
      attributes: { Color: 'Blue' },
    });
    assert.equal(added.status, 201, added.text);
    await world.approve(product.id);
    const search = await world.call('GET', `/search?q=${encodeURIComponent(product.name)}`);
    assert.equal(search.status, 200, search.text);
    const found = search.data.find((row: { id: string }) => row.id === product.id);
    assert.equal(found.variants.length, 2, 'cards must open the option picker');
    assert.equal(found.variants[0].stock, 0);
    const available = found.variants.find((variant: { stock: number }) => variant.stock > 0);
    const cart = await world.call('POST', '/cart/items', world.customer, { variantId: available.id, quantity: 1 });
    assert.equal(cart.status, 201, cart.text);
  });

  it('literal comma facets and repeated choices match browse, search and facet counts', async () => {
    const category = await world.category();
    await CategoryAttribute.create({ categoryId: category.id, name: 'Material', type: 'ENUM', options: ['Cotton, Linen', 'Silk'] });
    const product = await world.liveProduct(world.a, { categoryId: category.id });
    const edit = await world.call('PATCH', `/products/variants/${product.variantId}`, world.a.owner, {
      attributes: { Material: 'Cotton, Linen' },
    });
    assert.equal(edit.status, 200, edit.text);
    const query = `categoryId=${category.id}&material=${encodeURIComponent('Cotton, Linen')}&material=Silk`;
    for (const path of [`/products?view=shop&${query}`, `/search?q=${encodeURIComponent(product.name)}&${query}`]) {
      const reply = await world.call('GET', path);
      assert.equal(reply.status, 200, reply.text);
      assert.ok(
        reply.data.some((row: { id: string }) => row.id === product.id),
        reply.text,
      );
    }
    const facets = await world.call('GET', `/categories/${category.id}/facets?${query}`);
    assert.equal(facets.status, 200, facets.text);
    assert.ok(JSON.stringify(facets.data).includes('Cotton, Linen'), facets.text);
  });

  for (const action of ['approve', 'reject'] as const) {
    it(`${action} rolls back status if its required audit cannot be saved`, async () => {
      const product = await world.draftProduct(world.a);
      assert.equal((await world.call('POST', `/products/${product.id}/submit`, world.a.owner)).status, 200);
      const original = AuditLog.create.bind(AuditLog);
      mock.method(AuditLog, 'create', async (values: any, ...args: any[]) => {
        if (values.action === (action === 'approve' ? 'PRODUCT_APPROVED' : 'PRODUCT_REJECTED')) throw new Error('Injected audit failure');
        return original(values, ...args);
      });
      const result = await world.call(
        'POST',
        `/products/${product.id}/${action}`,
        world.admin,
        action === 'reject' ? { rejectionNote: 'Needs corrections' } : {},
      );
      assert.equal(result.status, 500, result.text);
      const [state] = await rows<{ status: string }>('SELECT status FROM products WHERE id=:id', { id: product.id });
      assert.equal(state!.status, 'PENDING_APPROVAL');
      mock.restoreAll();
      const retry = await world.call(
        'POST',
        `/products/${product.id}/${action}`,
        world.admin,
        action === 'reject' ? { rejectionNote: 'Needs corrections' } : {},
      );
      assert.equal(retry.status, 200, retry.text);
    });
  }

  it('an edit cannot be approved by its maker while the edit audit is pending', async () => {
    const product = await world.draftProduct(world.a);
    assert.equal((await world.call('POST', `/products/${product.id}/submit`, world.a.owner)).status, 200);
    const reached = gate();
    const release = gate();
    const original = AuditLog.create.bind(AuditLog);
    mock.method(AuditLog, 'create', async (values: any, ...args: any[]) => {
      if (values.action === 'PRODUCT_UPDATED_ON_BEHALF' && values.entityId === product.id) {
        reached.release();
        await release.promise;
      }
      return original(values, ...args);
    });
    const edit = world.call('PATCH', `/products/${product.id}`, world.admin, { description: 'Prepared by the approving admin' });
    await reached.promise;
    const approval = world.call('POST', `/products/${product.id}/approve`, world.admin, {});
    // The edit holds the product lock until both the change and provenance are durable.
    try {
      await waitForDatabaseLock('%products%');
    } finally {
      release.release();
    }
    assert.equal((await edit).status, 200);
    const result = await approval;
    assert.equal(result.status, 403, result.text);
  });

  it('an audit failure rolls back an on-behalf edit', async () => {
    const product = await world.draftProduct(world.a);
    const before = await world.call('GET', `/products/${product.id}`, world.admin);
    const original = AuditLog.create.bind(AuditLog);
    mock.method(AuditLog, 'create', async (values: any, ...args: any[]) => {
      if (values.action === 'PRODUCT_UPDATED_ON_BEHALF') throw new Error('Injected edit audit failure');
      return original(values, ...args);
    });
    const reply = await world.call('PATCH', `/products/${product.id}`, world.admin, { description: 'Must roll back' });
    assert.equal(reply.status, 500, reply.text);
    const after = await world.call('GET', `/products/${product.id}`, world.admin);
    assert.equal(after.data.description, before.data.description);
  });

  it('variant and media mutations roll back with their on-behalf audit', async () => {
    const product = await world.draftProduct(world.a);
    const original = AuditLog.create.bind(AuditLog);
    mock.method(AuditLog, 'create', async (values: any, ...args: any[]) => {
      if (/ON_BEHALF$/.test(values.action)) throw new Error('Injected provenance failure');
      return original(values, ...args);
    });
    const operations: Array<[string, string, object?]> = [
      [
        'POST',
        `/products/${product.id}/variants`,
        { sku: `FAIL-${unique()}`, price: 90, changeReason: 'Vendor asked for this correction' },
      ],
      ['PATCH', `/products/variants/${product.variantId}`, { price: 90, changeReason: 'Vendor asked for this correction' }],
      ['DELETE', `/products/variants/${product.variantId}`],
      ['POST', `/products/${product.id}/images`, { url: 'https://example.invalid/another.jpg' }],
      ['PATCH', `/products/images/${product.imageId}`, { url: 'https://example.invalid/replaced.jpg' }],
      ['DELETE', `/products/images/${product.imageId}`],
      ['PATCH', `/products/images/${product.imageId}/primary`],
    ];
    for (const [method, path, body] of operations) {
      const result = await world.call(method, path, world.admin, body);
      assert.equal(result.status, 500, `${method} ${path}: ${result.text}`);
      const detail = await world.call('GET', `/products/${product.id}`, world.admin);
      assert.equal(detail.data.variants.length, 1);
      assert.equal(Number(detail.data.variants[0].price), 100);
      assert.equal(detail.data.images.length, 1);
      assert.equal(detail.data.images[0].url, 'https://example.invalid/a.jpg');
    }
  });

  it('assisted creation and submission keep provenance atomic', async () => {
    const category = await world.category();
    const name = `Assisted ${unique()}`;
    const original = AuditLog.create.bind(AuditLog);
    const fault = mock.method(AuditLog, 'create', async (values: any, ...args: any[]) => {
      if (values.action === 'PRODUCT_CREATED_ON_BEHALF') throw new Error('Injected creation provenance failure');
      return original(values, ...args);
    });
    const body = { vendorId: world.a.id, product: { categoryId: category.id, name, description: 'Assisted draft', basePrice: 100 } };
    assert.equal((await world.call('POST', '/products/on-behalf', world.admin, body)).status, 500);
    assert.equal((await rows('SELECT id FROM products WHERE name=:name', { name })).length, 0);
    fault.mock.restore();
    const created = await world.call('POST', '/products/on-behalf', world.admin, body);
    assert.equal(created.status, 201, created.text);
    const id = created.data.id;
    assert.equal((await rows(`SELECT id FROM audit_logs WHERE "entityId"=:id AND action='PRODUCT_CREATED_ON_BEHALF'`, { id })).length, 1);
    assert.equal((await world.call('POST', `/products/${id}/variants`, world.a.owner, { sku: `AS-${unique()}`, price: 100 })).status, 201);
    assert.equal((await world.call('POST', `/products/${id}/images`, world.a.owner, { url: 'https://example.invalid/a.jpg' })).status, 201);
    mock.method(AuditLog, 'create', async (values: any, ...args: any[]) => {
      if (values.action === 'PRODUCT_SUBMITTED_ON_BEHALF') throw new Error('Injected submission provenance failure');
      return original(values, ...args);
    });
    const submit = await world.call('POST', `/products/${id}/submit-on-behalf`, world.admin, {
      consentNote: 'Vendor agreed by phone for this listing',
    });
    assert.equal(submit.status, 500, submit.text);
    assert.equal((await world.call('GET', `/products/${id}`, world.admin)).data.status, 'DRAFT');
  });

  it('rejects sub-paise inputs and prevents legacy zero prices from publication', async () => {
    const product = await world.draftProduct(world.a);
    for (const price of [0.001, 0.99, 1.001]) {
      const reply = await world.call('PATCH', `/products/variants/${product.variantId}`, world.a.owner, { price });
      assert.equal(reply.status, 422, reply.text);
      const base = await world.call('PATCH', `/products/${product.id}`, world.a.owner, { basePrice: price });
      assert.equal(base.status, 422, base.text);
    }
    const valid = await world.call('PATCH', `/products/variants/${product.variantId}`, world.a.owner, { price: 12.34 });
    assert.equal(valid.status, 200, valid.text);
    await rows('UPDATE product_variants SET price=0 WHERE id=:id RETURNING id', { id: product.variantId });
    const submit = await world.call('POST', `/products/${product.id}/submit`, world.a.owner);
    assert.equal(submit.status, 422, submit.text);
  });

  it('requires a fresh quote after checkout waits for a repricing transaction', async () => {
    const product = await world.liveProduct(world.a, { price: 100, stock: 10 });
    await rows('DELETE FROM cart_items WHERE "cartId" IN (SELECT id FROM carts WHERE "userId"=:id) RETURNING id', {
      id: world.customer.id,
    });
    assert.equal((await world.call('POST', '/cart/items', world.customer, { variantId: product.variantId, quantity: 1 })).status, 201);
    const input = { shippingAddressId: world.addressId, paymentMethod: 'COD' };
    const getQuote = async () => world.expectStatus(await world.call('POST', '/checkout/quote', world.customer, input), 200, 'quote').data;
    const originalQuote = await getQuote();
    let blockerPid: number | undefined;
    const reached = gate();
    const release = gate();
    const original = ProductVariant.prototype.update;
    mock.method(ProductVariant.prototype, 'update', async function (this: ProductVariant, values: any, options: any) {
      const result = await original.call(this, values, options);
      if (this.id === product.variantId && values.price === 200) {
        const [backend] = await sequelize.query<{ pid: number }>('SELECT pg_backend_pid() AS pid', {
          type: QueryTypes.SELECT, transaction: options.transaction,
        });
        blockerPid = backend!.pid;
        reached.release();
        await release.promise;
      }
      return result;
    });
    const repricing = world.call('PATCH', `/products/variants/${product.variantId}`, world.admin, {
      price: 200,
      changeReason: 'Correct the listed selling price',
    });
    await reached.promise;
    const checkout = world.call(
      'POST',
      '/checkout',
      world.customer,
      { ...input, quoteRevision: originalQuote.quoteRevision },
      { 'idempotency-key': world.requestId() },
    );
    try {
      let blocked = false;
      for (let attempt = 0; attempt < 100 && !blocked; attempt += 1) {
        const [result] = await rows<{ blocked: boolean }>(
          'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND :pid = ANY(pg_blocking_pids(pid))) AS blocked',
          { pid: blockerPid! },
        );
        blocked = Boolean(result?.blocked);
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(blocked, true, 'checkout waits for the editing transaction');
    } finally {
      release.release();
    }
    assert.equal((await repricing).status, 200);
    const stale = await checkout;
    assert.equal(stale.status, 409, stale.text);
    assert.equal(stale.error.code, 'CHECKOUT_QUOTE_CHANGED');
    const updated = await getQuote();
    const result = world.expectStatus(await world.call('POST', '/checkout', world.customer, {
      ...input, quoteRevision: updated.quoteRevision,
    }), 201, 'place at the freshly reviewed price');
    const [line] = await rows<{ unitPricePaise: number }>(
      'SELECT oi."unitPricePaise" FROM order_items oi JOIN sub_orders so ON so.id=oi."subOrderId" WHERE so."orderId"=:id AND oi."variantId"=:variantId',
      { id: result.data.orderId, variantId: product.variantId },
    );
    assert.equal(Number(line!.unitPricePaise), 20000);
  });
});
