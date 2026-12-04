import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

describe('stock history and the inventory list', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  const history = async (variantId: string, who = world.a.owner) => {
    const reply = await world.call('GET', `/inventory/variants/${variantId}/movements?limit=50`, who);
    assert.equal(reply.status, 200, reply.text);
    return reply.data as Json[];
  };
  const brief = (list: Json[]) => list.map((row) => [row.reason, row.quantityBefore, row.quantityAfter, row.by]);

  it('records every change with who made it and why', async () => {
    const product = await world.liveProduct(world.a, { stock: 10 });
    const stock = (value: number, expected: number, who = world.a.owner) =>
      world.call('PATCH', `/inventory/variants/${product.variantId}/stock`, who, { stock: value, expectedStock: expected });
    world.expectStatus(await stock(8, 10), 200, 'edit');
    world.expectStatus(await world.call('PATCH', `/products/variants/${product.variantId}`, world.admin, { stock: 9, expectedStock: 8 }), 200, 'platform');
    await rows('DELETE FROM cart_items WHERE "cartId" IN (SELECT id FROM carts WHERE "userId" = :id) RETURNING id', { id: world.customer.id });
    await world.call('POST', '/cart/items', world.customer, { variantId: product.variantId, quantity: 2 });
    const order = world.expectStatus(
      await world.call('POST', '/checkout', world.customer,
        { shippingAddressId: world.addressId, billingAddressId: world.addressId, paymentMethod: 'COD' }, { 'idempotency-key': world.requestId() }),
      201, 'order',
    ).data;
    const [part] = await rows<{ id: string }>('SELECT id FROM sub_orders WHERE "orderId" = :id', { id: order.orderId });
    world.expectStatus(await world.call('PATCH', `/suborders/${part!.id}/status`, world.a.owner, { status: 'CANCELLED', cancellationReason: 'Out of stock' }), 200, 'cancel');
    world.expectStatus(await stock(9, 9), 200, 'no change');

    const list = await history(product.variantId);
    assert.deepEqual(brief(list), [
      ['ORDER_CANCELLED', 7, 9, 'SELLER'],
      ['ORDER_PLACED', 9, 7, 'CUSTOMER'],
      ['MANUAL_EDIT', 8, 9, 'PLATFORM'],
      ['MANUAL_EDIT', 10, 8, 'SELLER'],
      ['NEW_OPTION', 0, 10, 'SELLER'],
    ]);
    assert.equal(list[1]!.referenceId, order.orderId);
    assert.equal(list[1]!.actorName, null, 'a seller is not told who bought');
    assert.ok(list[3]!.actorName, 'own team is named');
    assert.ok((await history(product.variantId, world.admin))[1]!.actorName, 'the platform sees every name');
    assert.equal((await world.call('GET', `/inventory/variants/${product.variantId}/movements`, world.b.owner)).status, 403);
    const audit = await rows('SELECT id FROM audit_logs WHERE action = \'STOCK_UPDATED\' AND "entityId" = :id', { id: product.variantId });
    assert.equal(audit.length, 2);
  });

  it('lists all of a seller\'s stock with its level, and drafts are never "low"', async () => {
    const vendor = await world.createVendor();
    const out = await world.liveProduct(vendor, { stock: 0 });
    const plenty = await world.liveProduct(vendor, { stock: 100 });
    const few = await world.liveProduct(vendor, { stock: 4 });
    const draft = await world.draftProduct(vendor, { stock: 0 });
    const list = async (query: string, who = vendor.owner) => {
      const reply = await world.call('GET', `/inventory/variants?limit=50&${query}`, who);
      assert.equal(reply.status, 200, reply.text);
      return reply.data as Json[];
    };
    const levels = Object.fromEntries((await list('')).map((row) => [row.id, row.stockLevel]));
    assert.deepEqual(levels, { [out.variantId]: 'OUT_OF_STOCK', [few.variantId]: 'CRITICAL', [plenty.variantId]: 'OK', [draft.variantId]: 'OUT_OF_STOCK' });
    assert.deepEqual((await list('level=CRITICAL')).map((row) => row.id).sort(), [out.variantId, few.variantId, draft.variantId].sort());
    assert.deepEqual((await list('status=DRAFT')).map((row) => row.id), [draft.variantId]);
    assert.ok((await list(`vendorId=${vendor.id}`, world.admin)).length === 4);
    const [named] = await rows<{ businessName: string }>('SELECT "businessName" FROM vendors WHERE id = :id', { id: vendor.id });
    assert.deepEqual((await list(`vendorId=${vendor.id}`, world.admin))[0]!.product.vendor, { id: vendor.id, businessName: named!.businessName }, 'whose stock it is');
    assert.ok((await list(`vendorId=${vendor.id}`, world.a.owner)).every((row) => row.product.vendorId === world.a.id), 'a seller only ever sees their own');
    const low = await world.call('GET', '/inventory/low-stock?limit=50', vendor.owner);
    assert.deepEqual((low.data as Json[]).map((row) => row.id).sort(), [out.variantId, few.variantId].sort());
  });

  it('takes the critical level from the platform settings', async () => {
    const vendor = await world.createVendor();
    const few = await world.liveProduct(vendor, { stock: 4 });
    const current = (await world.call('GET', '/settings', world.admin)).data;
    const save = (criticalStockUnits: number) => world.call('PUT', '/settings', world.admin, { ...current, criticalStockUnits });
    try {
      world.expectStatus(await save(2), 200, 'settings');
      const list = (await world.call('GET', '/inventory/variants', vendor.owner)).data as Json[];
      assert.equal(list.find((row) => row.id === few.variantId).stockLevel, 'LOW');
      assert.equal(((await world.call('GET', '/inventory/low-stock?level=CRITICAL', vendor.owner)).data as Json[]).length, 0);
      // A settings screen that does not send it keeps the saved value.
      const { criticalStockUnits: _omitted, ...without } = (await world.call('GET', '/settings', world.admin)).data;
      world.expectStatus(await world.call('PUT', '/settings', world.admin, without), 200, 'resave');
      assert.equal((await world.call('GET', '/settings', world.admin)).data.criticalStockUnits, 2);
    } finally {
      await save(current.criticalStockUnits ?? 5);
    }
  });

  /** Stock written anywhere else would leave a hole in the history. */
  it('is the only way application code changes stock', () => {
    const root = path.resolve(__dirname, '../../..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') walk(full);
        } else if (entry.name.endsWith('.ts') && !full.endsWith('inventory/stockLedger.ts')) {
          const source = readFileSync(full, 'utf8');
          if (/(increment|decrement)\(\s*['"]stock['"]|\.update\(\{[^}]*\bstock:/.test(source)) offenders.push(path.relative(root, full));
        }
      }
    };
    walk(root);
    // The manual editors write a typed figure and record it themselves.
    assert.deepEqual(offenders, ['modules/inventory/inventory.service.ts']);
    assert.match(readFileSync(path.join(root, 'modules/inventory/inventory.service.ts'), 'utf8'), /recordStockMovement\(/);
  });
});
