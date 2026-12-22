import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { env } from '@config/env';
import { AuditLog, Coupon, CreditNote, ReturnRequest, WalletLedger } from '@database/models';
import { computeReconciliationSummary } from '@modules/reports/engine/queryHelpers';
import { SKIP_ON_DEV_DB, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

async function buy(quantity = 1, both = false, couponCode?: string) {
  const category = await world.category({ returnWindowDays: 30 });
  const sellers = both ? [world.a, world.b] : [world.a];
  for (const seller of sellers) {
    const product = await world.liveProduct(seller, { categoryId: category.id, price: 700, stock: quantity + 2 });
    world.expectStatus(await world.call('POST', '/cart/items', world.customer, { variantId: product.variantId, quantity }), 201, 'cart');
  }
  const checkedOut = world.expectStatus(await world.call('POST', '/checkout', world.customer, {
    shippingAddressId: world.addressId, billingAddressId: world.addressId, paymentMethod: 'COD', couponCode,
  }, { 'idempotency-key': world.requestId() }), 201, 'checkout').data;
  return readOrder(checkedOut.orderId);
}

async function readOrder(id: string, actor = world.customer): Promise<Json> {
  return world.expectStatus(await world.call('GET', `/orders/${id}`, actor), 200, 'order detail').data;
}

function dispatch(part: Json, trackingId: string) {
  const seller = part.vendorId === world.a.id ? world.a : world.b;
  return world.call('PATCH', `/suborders/${part.id}/status`, seller.owner, { status: 'SHIPPED', trackingId });
}

function shipmentStatus(id: string, status: string, extra: Record<string, unknown> = {}) {
  return world.call('PATCH', `/shipping/admin/shipments/${id}/status`, world.admin, { status, ...extra });
}

async function delivered(quantity = 1, codCollected = true, couponCode?: string) {
  const order = await buy(quantity, false, couponCode);
  const trackingId = unique();
  world.expectStatus(await dispatch(order.subOrders[0], trackingId), 200, 'vendor dispatch');
  const { shipment } = (await readOrder(order.id)).subOrders[0];
  world.expectStatus(await shipmentStatus(shipment.id, 'DELIVERED', { codCollected }), 200, 'admin delivery');
  return (await readOrder(order.id)).subOrders[0];
}

function requestReturn(itemId: string, type: 'REFUND' | 'EXCHANGE' = 'REFUND') {
  return world.call('POST', '/returns', world.customer, {
    orderItemId: itemId, reasonCode: 'DAMAGED', reason: 'Damaged on arrival', returnQuantity: 1, type,
  });
}

function moveReturn(id: string, status: string) {
  return world.call('PATCH', `/returns/${id}/transition`, world.admin, { status });
}

async function scheduled(itemId: string, type: 'REFUND' | 'EXCHANGE' = 'REFUND') {
  const request = world.expectStatus(await requestReturn(itemId, type), 201, 'customer return').data;
  world.expectStatus(await moveReturn(request.id, 'APPROVED'), 200, 'approve return');
  world.expectStatus(await moveReturn(request.id, 'PICKUP_SCHEDULED'), 200, 'schedule pickup');
  return request;
}

describe('P0 and P1 operations across admin, seller, and customer', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => { world = await startCatalogWorld(); });
  after(async () => { await world?.close(); });

  it('serializes approval with customer withdrawal', async () => {
    const part = await delivered();
    const { id } = world.expectStatus(await requestReturn(part.items[0].id), 201, 'request').data;
    const [approval, withdrawal] = await Promise.all([
      moveReturn(id, 'APPROVED'),
      world.call('POST', `/returns/${id}/cancel`, world.customer, {}),
    ]);
    const row = await ReturnRequest.findByPk(id, { paranoid: false });
    assert.ok(row);
    if (approval.status === 200) {
      assert.equal(withdrawal.status, 422);
      assert.equal(row.status, 'APPROVED');
      assert.equal(row.deletedAt, null);
    } else {
      assert.equal(approval.status, 404);
      assert.equal(withdrawal.status, 200);
      assert.ok(row.deletedAt);
      assert.equal(row.status, 'REQUESTED');
    }
  });

  it('records identical concurrent dispatches once and permits a tracking correction', async () => {
    const part = (await buy()).subOrders[0];
    const tracking = unique();
    const audits = () => AuditLog.count({ where: { action: 'SUBORDER_STATUS_UPDATED', entityId: part.id } });
    const results = await Promise.all([dispatch(part, tracking), dispatch(part, tracking)]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);
    assert.equal(await audits(), 1);
    world.expectStatus(await dispatch(part, unique()), 200, 'correction');
    assert.equal(await audits(), 2);
  });

  it('preserves an individual archive racing a batch pause', async () => {
    const { batch, coupons } = world.expectStatus(await world.call('POST', '/coupons/bulk', world.admin, {
      name: unique(), count: 2, template: {
        type: 'PERCENTAGE', value: 5, status: 'ACTIVE',
        startDate: new Date().toISOString(), endDate: new Date(Date.now() + 86400000).toISOString(),
      },
    }), 201, 'batch').data;
    const results = await Promise.all([
      world.call('PATCH', `/coupons/batches/${batch.id}/status`, world.admin, { status: 'PAUSED' }),
      world.call('PATCH', `/coupons/${coupons[0].id}/status`, world.admin, { status: 'ARCHIVED' }),
    ]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);
    assert.equal((await Coupon.findByPk(coupons[0].id))?.status, 'ARCHIVED');
    assert.equal((await Coupon.findByPk(coupons[1].id))?.status, 'PAUSED');
  });

  it('counts a recovered vendor coupon in earnings without reporting a return fee', async () => {
    const code = unique().toUpperCase();
    const coupon = world.expectStatus(await world.call('POST', '/coupons/vendor', world.a.owner, {
      code, type: 'PERCENTAGE', value: 10, minQuantity: 2, startDate: new Date().toISOString(),
      endDate: new Date(Date.now() + 86_400_000).toISOString(),
    }), 201, 'create vendor offer').data;
    world.expectStatus(await world.call('PATCH', `/coupons/${coupon.id}/status`, world.admin, {
      status: 'ACTIVE',
    }), 200, 'approve offer');
    const from = new Date();
    const part = await delivered(2, true, code);
    const request = await scheduled(part.items[0].id);
    world.expectStatus(await moveReturn(request.id, 'RECEIVED'), 200, 'return one unit');
    const row = await ReturnRequest.findByPk(request.id);
    assert.ok(Number(row?.offerAdjustmentPaise) > 0);
    const summary = await computeReconciliationSummary({ vendorId: world.a.id, from, to: new Date() });
    assert.equal(summary.returnFeesKeptPaise, 0);
    assert.equal(summary.platformFundedDiscountPaise, 0);
    assert.equal(summary.accountedPaise, summary.customerPaymentsPaise);
  });

  it('rolls back a wallet refund if its credit note cannot commit and allows one retry', async () => {
    const part = await delivered();
    const request = await scheduled(part.items[0].id);
    const credits = () => WalletLedger.count({ where: { referenceId: request.id, type: 'CREDIT' } });
    const notes = () => CreditNote.count({ where: { returnRequestId: request.id } });
    CreditNote.addHook('afterCreate', 'interruptReturnNote', (note) => {
      if (note.returnRequestId === request.id) throw new Error('Interrupted credit note');
    });
    try {
      assert.equal((await moveReturn(request.id, 'RECEIVED')).status, 500);
    } finally {
      CreditNote.removeHook('afterCreate', 'interruptReturnNote');
    }
    assert.equal((await ReturnRequest.findByPk(request.id))?.status, 'PICKUP_SCHEDULED');
    assert.equal(await credits(), 0);
    assert.equal(await notes(), 0);
    world.expectStatus(await moveReturn(request.id, 'RECEIVED'), 200, 'retry pickup');
    assert.equal(await credits(), 1);
    assert.equal(await notes(), 1);
  });

  it('dispatches both vendor parcels concurrently and corrects tracking without moving the parcel backward', async () => {
    const order = await buy(1, true);
    const original = order.subOrders.map(() => unique());
    const dispatched = await Promise.all(order.subOrders.map((part: Json, index: number) => dispatch(part, original[index])));
    for (const result of dispatched) world.expectStatus(result, 200, 'concurrent vendor dispatch');
    const shipped = await readOrder(order.id, world.admin);
    assert.equal(shipped.status, 'SHIPPED');
    const part = shipped.subOrders[0];
    world.expectStatus(await shipmentStatus(part.shipment.id, 'OUT_FOR_DELIVERY'), 200, 'admin shipment progress');
    const corrected = unique();
    world.expectStatus(await dispatch(part, corrected), 200, 'vendor tracking correction');
    const track = world.expectStatus(await world.call('GET', `/shipping/tracking/${corrected}`, world.customer), 200, 'customer tracking');
    assert.equal(track.data.status, 'OUT_FOR_DELIVERY');
    assert.equal((await world.call('GET', `/shipping/tracking/${part.shipment.trackingNumber}`, world.customer)).status, 404);
  });

  it('credits no cash on an uncollected parcel, even when an admin marks the return received', async () => {
    const part = await delivered(1, false);
    const estimated = world.expectStatus(await world.call('GET', `/returns/estimate?orderItemId=${part.items[0].id}`, world.customer), 200, 'estimate');
    assert.equal(estimated.data.refund, 0);
    const request = await scheduled(part.items[0].id);
    world.expectStatus(await world.call('GET', `/returns/${request.id}`, world.a.owner), 200, 'seller return view');
    const received = world.expectStatus(await moveReturn(request.id, 'RECEIVED'), 200, 'receive return');
    assert.equal(received.data.walletRefundAmount, 0);
    const buyerView = world.expectStatus(await world.call('GET', `/returns/${request.id}`, world.customer), 200, 'buyer return view');
    assert.equal(buyerView.data.refundAmount, 0);
  });

  it('records carrier delivery without claiming COD, and lets admin reconcile it explicitly', async (t) => {
    const secret = env.SHIPPING_WEBHOOK_SECRETS.auditcarrier;
    if (!secret) return t.skip('requires the local carrier signing secret');
    const order = await buy();
    const trackingNumber = unique();
    world.expectStatus(await dispatch(order.subOrders[0], trackingNumber), 200, 'seller dispatch');
    const payload = { trackingNumber, status: 'DELIVERED' };
    const signature = createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex');
    const carrier = world.expectStatus(await world.call('POST', '/shipping/webhooks/auditcarrier', null, payload, {
      'x-shipping-signature': signature,
    }), 200, 'signed carrier event');
    assert.equal(carrier.data.shipment.codCollected, false);
    assert.equal((await readOrder(order.id)).paymentStatus, 'PENDING');
    const shipment = carrier.data.shipment;
    assert.equal((await shipmentStatus(shipment.id, 'DELIVERED', { codCollected: true, codCollectedAmount: 1, reason: 'Receipt' })).status, 422);
    world.expectStatus(await shipmentStatus(shipment.id, 'DELIVERED', {
      codCollected: true, codCollectedAmount: Number(shipment.codAmount), reason: 'Carrier receipt verified',
    }), 200, 'admin reconciliation');
    assert.equal((await readOrder(order.id)).paymentStatus, 'PAID');
    const sellerTracking = world.expectStatus(await world.call('GET', `/shipping/tracking/${trackingNumber}`, world.a.owner), 200, 'seller tracking');
    assert.equal(sellerTracking.data.codCollected, true);
  });

  it('holds a refund while disputed and leaves it unpaid if admin upholds the dispute', async () => {
    const part = await delivered();
    const request = await scheduled(part.items[0].id);
    const path = `/returns/${request.id}`;
    world.expectStatus(await world.call('POST', `${path}/dispute`, world.a.owner, {
      reason: 'Wrong item', description: 'The parcel contained a different product.',
    }), 200, 'vendor dispute');
    const adminRows = world.expectStatus(await world.call('GET', `/returns/admin?search=${request.id}`, world.admin), 200, 'admin return list');
    assert.equal(adminRows.data.find((row: Json) => row.id === request.id)?.disputeReason, 'Wrong item');
    assert.equal((await moveReturn(request.id, 'REFUNDED')).status, 422);
    const received = world.expectStatus(await moveReturn(request.id, 'RECEIVED'), 200, 'record receipt');
    assert.equal(received.data.refundStatus, 'NONE');
    world.expectStatus(await world.call('POST', `${path}/resolve-dispute`, world.admin, {
      resolution: 'UPHELD', notes: 'Confirmed the item does not match.',
    }), 200, 'uphold dispute');
    const buyerView = world.expectStatus(await world.call('GET', path, world.customer), 200, 'buyer return view');
    assert.equal(buyerView.data.status, 'REJECTED');
    assert.equal(buyerView.data.refundAmount, null);
  });

  it('accepts the remaining unit after a settled partial refund and rejects an additional concurrent request', async () => {
    const part = await delivered(2);
    const item = part.items[0];
    const first = await scheduled(item.id);
    world.expectStatus(await moveReturn(first.id, 'RECEIVED'), 200, 'refund first unit');
    const remaining = await Promise.all([requestReturn(item.id), requestReturn(item.id)]);
    assert.deepEqual(remaining.map((result) => result.status).sort(), [201, 422]);
    const approved = remaining.find((result) => result.status === 201)!.data;
    world.expectStatus(await moveReturn(approved.id, 'APPROVED'), 200, 'approve remaining unit');
    world.expectStatus(await moveReturn(approved.id, 'PICKUP_SCHEDULED'), 200, 'schedule remaining unit');
    world.expectStatus(await moveReturn(approved.id, 'RECEIVED'), 200, 'refund remaining unit');
    assert.equal((await requestReturn(item.id)).status, 422);
  });

  it('records failed pickup, reschedules, and closes without payment', async () => {
    const part = await delivered();
    const request = await scheduled(part.items[0].id);
    const path = `/returns/${request.id}`;
    const fail = (outcome: 'RETRY' | 'CLOSE') => world.call('POST', `${path}/pickup-failed`, world.admin, { outcome, reason: 'No one home' });
    assert.equal(world.expectStatus(await fail('RETRY'), 200, 'retry pickup').data.status, 'APPROVED');
    world.expectStatus(await moveReturn(request.id, 'PICKUP_SCHEDULED'), 200, 'reschedule pickup');
    world.expectStatus(await fail('CLOSE'), 200, 'close failed pickup');
    const customerView = world.expectStatus(await world.call('GET', path, world.customer), 200, 'buyer return view').data;
    assert.equal(customerView.pickupFailureCount, 2);
    assert.equal(customerView.status, 'REJECTED');
    assert.equal(customerView.refundAmount, null);
  });

  it('tracks replacement dispatch separately and requires admin confirmation before closing the exchange', async () => {
    const part = await delivered();
    const exchange = await scheduled(part.items[0].id, 'EXCHANGE');
    const path = `/returns/${exchange.id}`;
    const received = world.expectStatus(await moveReturn(exchange.id, 'RECEIVED'), 200, 'receive original');
    assert.equal(received.data.replacementDeliveredAt, null);
    assert.equal((await moveReturn(exchange.id, 'CLOSED')).status, 422);
    const trackingNumber = unique();
    world.expectStatus(await world.call('POST', `${path}/replacement/dispatch`, world.a.owner, { trackingNumber }), 200, 'seller replacement dispatch');
    const buyerView = world.expectStatus(await world.call('GET', path, world.customer), 200, 'buyer replacement tracking').data;
    assert.equal(buyerView.replacementTrackingNumber, trackingNumber);
    assert.equal(buyerView.replacementDeliveredAt, null);
    world.expectStatus(await world.call('POST', `${path}/replacement/deliver`, world.admin), 200, 'admin confirms replacement delivery');
    world.expectStatus(await moveReturn(exchange.id, 'CLOSED'), 200, 'close exchange');
  });
});
