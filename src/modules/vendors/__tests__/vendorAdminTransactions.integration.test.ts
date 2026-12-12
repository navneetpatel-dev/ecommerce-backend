import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Vendor } from '@database/models';
import { subordersService } from '@modules/suborders/suborders.service';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

describe('vendor administration transactions', { skip: SKIP_ON_DEV_DB }, () => {
  let world: CatalogWorld;

  before(async () => { world = await startCatalogWorld(); });
  after(async () => { await world?.close(); });

  it('records only one decision when approval and rejection overlap', async () => {
    const vendor = await world.createVendor();
    await rows("UPDATE vendors SET status = 'PENDING' WHERE id = :id RETURNING id", { id: vendor.id });
    const hookName = 'pause-vendor-review';
    let firstRead: () => void;
    const reading = new Promise<void>((resolve) => { firstRead = resolve; });
    let release: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let paused = false;
    Vendor.addHook('afterFind', hookName, async (result, options) => {
      if (paused || !options.transaction || Array.isArray(result) || !result || result.id !== vendor.id) return;
      paused = true;
      firstRead();
      await gate;
    });
    try {
      const approval = world.call('PATCH', `/vendors/${vendor.id}/approve`, world.admin, {});
      await reading;
      const rejection = world.call('PATCH', `/vendors/${vendor.id}/reject`, world.admin, { reason: 'Conflicting review from a second browser' });
      await delay(100);
      release!();
      const [approved, rejected] = await Promise.all([approval, rejection]);
      world.expectStatus(approved, 200, 'approval wins the first lock');
      world.expectStatus(rejected, 422, 'rejection observes the completed review');
      const events = await rows<{ action: string }>(
        `SELECT action FROM audit_logs WHERE "entityId" = :id AND action IN ('VENDOR_APPROVE', 'VENDOR_REJECT')`,
        { id: vendor.id },
      );
      assert.deepEqual(events, [{ action: 'VENDOR_APPROVE' }]);
    } finally {
      release!();
      Vendor.removeHook('afterFind', hookName);
    }
  });

  it('rolls back the suspension and earlier cancellations if a later part fails', async () => {
    const seller = world.b;
    const product = await world.liveProduct(seller, { price: 700, stock: 5 });
    const parts: string[] = [];
    for (let index = 0; index < 2; index++) {
      world.expectStatus(await world.call('POST', '/cart/items', world.customer, { variantId: product.variantId, quantity: 1 }), 201, 'add to cart');
      const result = world.expectStatus(await world.call('POST', '/checkout', world.customer, {
        shippingAddressId: world.addressId, billingAddressId: world.addressId, paymentMethod: 'COD',
      }, { 'idempotency-key': world.requestId() }), 201, 'checkout').data;
      const order = world.expectStatus(await world.call('GET', `/orders/${result.orderId}`, world.admin), 200, 'get order').data;
      parts.push(order.subOrders[0].id);
    }

    const request = () => world.call('PATCH', `/vendors/${seller.id}/suspend`, world.admin, {
      reason: 'Suspended during a local verification', cancelActiveOrders: true,
    });
    const update = subordersService.updateStatus.bind(subordersService);
    let cancellations = 0;
    const injected = mock.method(subordersService, 'updateStatus', async (...args: Parameters<typeof update>) => {
      if (++cancellations === 2) throw new Error('Second cancellation failed');
      return update(...args);
    });

    try {
      world.expectStatus(await request(), 500, 'injected failure');
    } finally {
      injected.mock.restore();
    }

    assert.equal((await rows<{ status: string }>('SELECT status FROM vendors WHERE id = :id', { id: seller.id }))[0]?.status, 'APPROVED');
    const statuses = async () => (await rows<{ status: string }>('SELECT status FROM sub_orders WHERE id IN (:parts)', { parts })).map(({ status }) => status);
    assert.deepEqual(await statuses(), ['PENDING', 'PENDING']);
    world.expectStatus(await request(), 200, 'retry after rollback');
    assert.deepEqual(await statuses(), ['CANCELLED', 'CANCELLED']);
  });
});
