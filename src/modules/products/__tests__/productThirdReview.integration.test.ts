import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import { AuditLog } from '@database/models/auditLog.model';
import { notificationsService } from '@modules/notifications/notifications.service';
import { productsRepository } from '../products.repository';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
let notices: Array<Record<string, any>>;
const gate = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

describe('third Products review regressions', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  beforeEach(() => {
    notices = [];
    mock.method(notificationsService, 'enqueue', async (entry: any) => {
      notices.push(entry);
      return { id: 'captured-test-notice' } as never;
    });
  });
  afterEach(() => mock.restoreAll());
  after(async () => {
    await world.close();
  });
  const stockOf = async (id: string) =>
    (await rows<{ stock: number }>('SELECT stock FROM product_variants WHERE id=:id', { id }))[0]!.stock;

  it('rolls back stock, movements and all audits when platform provenance fails, so retry applies once', async () => {
    const product = await world.liveProduct(world.a, { stock: 10 });
    const original = AuditLog.create.bind(AuditLog);
    const fault = mock.method(AuditLog, 'create', async (entry: any, ...args: any[]) => {
      if (entry.action === 'PRODUCT_STOCK_UPDATED_ON_BEHALF') throw new Error('Injected platform stock audit failure');
      return original(entry, ...args);
    });
    const body = { stock: 20, expectedStock: 10 };
    const path = `/inventory/variants/${product.variantId}/stock`;
    const failed = await world.call('PATCH', path, world.admin, body);
    assert.equal(failed.status, 500, failed.text);
    assert.equal(await stockOf(product.variantId), 10);
    const [ledger] = await rows<{ n: number }>(
      `SELECT count(*)::int AS n FROM stock_movements WHERE "variantId"=:id AND reason='MANUAL_EDIT'`,
      { id: product.variantId },
    );
    const [audit] = await rows<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs WHERE "entityId"=:id AND action='STOCK_UPDATED'`, {
      id: product.variantId,
    });
    assert.equal(ledger!.n, 0);
    assert.equal(audit!.n, 0);
    fault.mock.restore();
    const retried = await world.call('PATCH', path, world.admin, body);
    assert.equal(retried.status, 200, retried.text);
    assert.equal(await stockOf(product.variantId), 20);
    const edits = await rows<{ metadata: any }>(
      `SELECT metadata FROM audit_logs WHERE "entityId"=:id AND action='PRODUCT_STOCK_UPDATED_ON_BEHALF'`,
      { id: product.id },
    );
    assert.equal(edits.length, 1);
    assert.deepEqual(edits[0]!.metadata.before, { stock: 10 });
    assert.deepEqual(edits[0]!.metadata.after, { stock: 20 });
  });

  it('audits the locked stock difference after intervening sales and survives a notification failure', async () => {
    const product = await world.liveProduct(world.a, { stock: 10 });
    await rows('UPDATE product_variants SET stock=7 WHERE id=:id RETURNING id', { id: product.variantId });
    mock.method(notificationsService, 'sendProductUpdatedByPlatform', async () => {
      throw new Error('Injected notification failure');
    });
    const reply = await world.call('PATCH', `/inventory/variants/${product.variantId}/stock`, world.admin, {
      stock: 20,
      expectedStock: 10,
    });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(await stockOf(product.variantId), 17);
    const [edit] = await rows<{ metadata: any }>(
      `SELECT metadata FROM audit_logs WHERE "entityId"=:id AND action='PRODUCT_STOCK_UPDATED_ON_BEHALF'`,
      { id: product.id },
    );
    assert.deepEqual(edit!.metadata.before, { stock: 7 });
    assert.deepEqual(edit!.metadata.after, { stock: 17 });
    await settle();
  });

  it('replays guest and account alerts on resume and does not resend them on later resumes', async () => {
    const product = await world.liveProduct(world.a, { stock: 0 });
    assert.equal((await world.call('POST', '/inventory/stock-alerts', world.customer, { variantId: product.variantId })).status, 201);
    assert.equal(
      (
        await world.call('POST', '/inventory/stock-alerts', null, {
          variantId: product.variantId,
          guestEmail: `guest-${unique()}@example.invalid`,
        })
      ).status,
      201,
    );
    assert.equal((await world.call('POST', `/products/${product.id}/pause`, world.a.owner)).status, 200);
    assert.equal(
      (await world.call('PATCH', `/inventory/variants/${product.variantId}/stock`, world.a.owner, { stock: 5, expectedStock: 0 })).status,
      200,
    );
    await settle();
    assert.equal(notices.filter((mail) => mail.type === 'STOCK_ALERT_REQUESTED').length, 0);
    assert.equal((await world.call('POST', `/products/${product.id}/resume`, world.a.owner)).status, 200);
    await settle();
    assert.equal(notices.filter((mail) => mail.type === 'STOCK_ALERT_REQUESTED').length, 2);
    const waiting = await rows('SELECT id FROM stock_alerts WHERE "variantId"=:id AND "notifiedAt" IS NULL', { id: product.variantId });
    assert.equal(waiting.length, 0);
    await world.call('POST', `/products/${product.id}/pause`, world.a.owner);
    await world.call('POST', `/products/${product.id}/resume`, world.a.owner);
    await settle();
    assert.equal(notices.filter((mail) => mail.type === 'STOCK_ALERT_REQUESTED').length, 2);
  });

  for (const paused of [false, true]) {
    it(`replays existing-variant alerts after review${paused ? ' only once the owner resumes' : ''}`, async () => {
      const product = await world.liveProduct(world.a, { stock: 0 });
      await world.call('POST', '/inventory/stock-alerts', world.customer, { variantId: product.variantId });
      if (paused) await world.call('POST', `/products/${product.id}/pause`, world.a.owner);
      const edit = await world.call('PATCH', `/products/variants/${product.variantId}`, world.a.owner, { price: 110 });
      assert.equal(edit.status, 200, edit.text);
      await world.call('PATCH', `/inventory/variants/${product.variantId}/stock`, world.a.owner, { stock: 3, expectedStock: 0 });
      await settle();
      await world.approve(product.id);
      await settle();
      assert.equal(notices.filter((mail) => mail.type === 'STOCK_ALERT_REQUESTED').length, paused ? 0 : 1);
      if (paused) {
        assert.equal((await world.call('POST', `/products/${product.id}/resume`, world.a.owner)).status, 200);
        await settle();
        assert.equal(notices.filter((mail) => mail.type === 'STOCK_ALERT_REQUESTED').length, 1);
      }
    });
  }

  async function upload(csv: string) {
    const form = new FormData();
    form.append('file', new Blob([csv], { type: 'text/csv' }), 'products.csv');
    const response = await fetch(`${world.base}/products/bulk-import`, {
      method: 'POST',
      headers: { authorization: `Bearer ${world.a.owner.token}` },
      body: form,
    });
    return { status: response.status, body: (await response.json()) as any };
  }
  it('refuses invalid COD cells per row without importing an unintended false value', async () => {
    const category = await world.category();
    const badName = `Invalid COD ${unique()}`;
    const goodName = `Valid COD ${unique()}`;
    const result = await upload(
      `categoryId,name,description,basePrice,codEnabled\n${category.id},${badName},x,100,truue\n${category.id},${goodName},x,100,false`,
    );
    assert.equal(result.status, 200);
    assert.deepEqual(
      result.body.data.map((row: any) => row.success),
      [false, true],
    );
    assert.match(result.body.data[0].error, /codEnabled/);
    assert.equal((await rows('SELECT id FROM products WHERE name=:name', { name: badName })).length, 0);
    const [saved] = await rows<{ codEnabled: boolean }>('SELECT "codEnabled" FROM products WHERE id=:id', {
      id: result.body.data[1].productId,
    });
    assert.equal(saved!.codEnabled, false);
  });
  it('rejects duplicate normalized CSV headers before writing any product', async () => {
    const category = await world.category();
    const name = `Duplicate header ${unique()}`;
    const result = await upload(`categoryId,name,description,basePrice, basePrice \n${category.id},${name},x,100,1`);
    assert.equal(result.status, 422);
    assert.match(result.body.error.message, /Duplicate CSV columns: basePrice/);
    assert.equal((await rows('SELECT id FROM products WHERE name=:name', { name })).length, 0);
  });

  it('both sellers can create the same permitted name when slug allocations collide', async () => {
    const category = await world.category();
    const name = `Concurrent ${unique()}`;
    const ready = gate();
    const release = gate();
    let attempts = 0;
    const create = productsRepository.create.bind(productsRepository);
    mock.method(productsRepository, 'create', async (data: any, ...args: any[]) => {
      if (data.name === name) {
        attempts++;
        if (attempts === 2) ready.release();
        await release.promise;
      }
      return create(data, ...args);
    });
    const body = { categoryId: category.id, name, description: 'Concurrent listing', basePrice: 100 };
    const requests = [world.a, world.b].map((vendor) => world.call('POST', '/products', vendor.owner, body));
    try {
      await ready.promise;
    } finally {
      release.release();
    }
    const results = await Promise.all(requests);
    for (const reply of results) assert.equal(reply.status, 201, reply.text);
    assert.notEqual(results[0]!.data.slug, results[1]!.data.slug);
    assert.equal(attempts, 3, 'the losing transaction retries with another slug');
    const duplicate = await world.call('POST', '/products', world.a.owner, body);
    assert.equal(duplicate.status, 422, duplicate.text);
  });

  it('does not turn a same-seller duplicate into a second product during a slug retry', async () => {
    const category = await world.category();
    const name = `Same seller ${unique()}`;
    const ready = gate();
    const release = gate();
    let arrivals = 0;
    const create = productsRepository.create.bind(productsRepository);
    mock.method(productsRepository, 'create', async (data: any, ...args: any[]) => {
      if (data.name === name) {
        arrivals++;
        if (arrivals === 2) ready.release();
        await release.promise;
      }
      return create(data, ...args);
    });
    const body = { categoryId: category.id, name, description: 'Concurrent duplicate', basePrice: 100 };
    const requests = [1, 2].map(() => world.call('POST', '/products', world.a.owner, body));
    try {
      await ready.promise;
    } finally {
      release.release();
    }
    const replies = await Promise.all(requests);
    assert.deepEqual(replies.map((reply) => reply.status).sort(), [201, 422]);
    assert.equal(
      (await rows('SELECT id FROM products WHERE name=:name AND "vendorId"=:vendorId', { name, vendorId: world.a.id })).length,
      1,
    );
  });

  it('retries draft renames when two sellers choose the same new name', async () => {
    const a = await world.draftProduct(world.a);
    const b = await world.draftProduct(world.b);
    const name = `Renamed concurrently ${unique()}`;
    const ready = gate();
    const release = gate();
    let attempts = 0;
    const update = productsRepository.update.bind(productsRepository);
    mock.method(productsRepository, 'update', async (id: string, data: any, ...args: any[]) => {
      if (data.name === name) {
        attempts++;
        if (attempts === 2) ready.release();
        await release.promise;
      }
      return update(id, data, ...args);
    });
    const requests = [
      [a, world.a],
      [b, world.b],
    ].map(([product, vendor]: any) => world.call('PATCH', `/products/${product.id}`, vendor.owner, { name }));
    try {
      await ready.promise;
    } finally {
      release.release();
    }
    const results = await Promise.all(requests);
    for (const reply of results) assert.equal(reply.status, 200, reply.text);
    assert.notEqual(results[0]!.data.slug, results[1]!.data.slug);
    assert.equal(attempts, 3);
  });
});
