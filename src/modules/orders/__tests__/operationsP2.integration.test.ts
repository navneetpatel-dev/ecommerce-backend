import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, describe, it, mock } from 'node:test';
import { env } from '@config/env';
import { subordersService } from '@modules/suborders/suborders.service';
import { notifyTicketAutoClosed, processReopenWindowReminders } from '@modules/notifications/events/supportEvents';
import { settingsService } from '@modules/settings/settings.service';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type Actor, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

async function call(method: string, path: string, actor: Actor, status: number, body?: unknown) {
  return world.expectStatus(await world.call(method, path, actor, body), status, path).data;
}

async function orderFor(sellers: CatalogWorld['a'][]) {
  for (const seller of sellers) {
    const product = await world.liveProduct(seller, { price: 750 });
    await call('POST', '/cart/items', world.customer, 201, { variantId: product.variantId, quantity: 1 });
  }
  const checkout = world.expectStatus(await world.call('POST', '/checkout', world.customer, {
    shippingAddressId: world.addressId, billingAddressId: world.addressId, paymentMethod: 'COD',
  }, { 'idempotency-key': world.requestId() }), 201, 'checkout').data;
  return call('GET', `/orders/${checkout.orderId}`, world.customer, 200);
}

async function notification(userId: string, type: string, id: string) {
  for (let retry = 0; retry < 30; retry++) {
    const [row] = await rows<{ template: Record<string, string> }>(
      `SELECT payload->'templateData' AS template FROM notification_logs WHERE "userId" = :userId AND type = :type AND "referenceId" LIKE :prefix ORDER BY "createdAt" DESC LIMIT 1`,
      { userId, type, prefix: `${id}%` },
    );
    if (row) return row.template;
    await delay(50);
  }
  assert.fail(`Missing notification ${type}`);
}

describe('P2 operations across admin, vendor, and customer', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => { world = await startCatalogWorld(); });
  after(async () => { await world?.close(); });

  it('rolls back remaining parcel cancellations on failure and permits a clean retry', async () => {
    const third = await world.createVendor();
    const order = await orderFor([world.a, world.b, third]);
    const vendorPart = order.subOrders.find((part: { vendorId: string }) => part.vendorId === world.a.id);
    await call('PATCH', `/suborders/${vendorPart.id}/status`, world.a.owner, 200, { status: 'CANCELLED' });
    const path = `/orders/${order.id}`;
    const update = subordersService.updateStatus.bind(subordersService);
    let calls = 0;
    const failure = mock.method(subordersService, 'updateStatus', async (...args: Parameters<typeof update>) => {
      if (++calls === 2) throw new Error('Fixture failure on the second part');
      return update(...args);
    });
    try {
      await call('POST', `${path}/cancel`, world.customer, 500);
      for (const actor of [world.customer, world.admin]) {
        const current = await call('GET', path, actor, 200);
        assert.deepEqual(current.subOrders.map((part: { status: string }) => part.status).sort(), ['CANCELLED', 'PENDING', 'PENDING']);
      }
    } finally {
      failure.mock.restore();
    }
    await call('POST', `${path}/cancel`, world.customer, 200);
    await call('POST', `${path}/cancel`, world.customer, 200);
    assert.equal((await call('GET', path, world.admin, 200)).status, 'CANCELLED');
    for (const seller of [world.a, world.b, third]) {
      const listing = await call('GET', '/suborders', seller.owner, 200);
      assert.equal(listing.find((part: { orderId: string }) => part.orderId === order.id)?.status, 'CANCELLED');
    }
  });

  it('checks shipping bands on create and edit and uses the valid seller rate in buyer quotes', async () => {
    const pincode = '560001';
    const zone = await call('POST', '/shipping/zones', world.admin, 201, { name: 'Band fixture', pincodePrefixes: [pincode] });
    const rate = { zoneId: zone.id, vendorId: world.a.id, method: 'STANDARD', price: 13, estimatedDays: 1 };
    await call('POST', '/shipping/rates', world.admin, 422, { ...rate, minWeightGrams: 700, maxWeightGrams: 600 });
    const valid = await call('POST', '/shipping/rates', world.admin, 201, { ...rate, minWeightGrams: 100, maxWeightGrams: 900 });
    const path = `/shipping/rates/${valid.id}`;
    await call('PATCH', path, world.admin, 422, { maxWeightGrams: 50 });
    await call('PATCH', path, world.a.owner, 403, { maxWeightGrams: 400 });
    await call('PATCH', path, world.admin, 200, { maxWeightGrams: 1000 });
    const product = await world.liveProduct(world.a, { price: 100 });
    const quote = await call('GET', `/shipping/rates?pincode=${pincode}&productId=${product.id}`, world.customer, 200);
    assert.equal(quote.find((entry: { method: string }) => entry.method === 'STANDARD')?.cost, 13);
    await call('PATCH', path, world.admin, 200, { freeShippingThreshold: 2000 });
    const cleared = await call('PATCH', path, world.admin, 200, { vendorId: null, freeShippingThreshold: null });
    assert.equal(cleared.vendorId, null);
    assert.equal(cleared.freeShippingThreshold, null);
  });

  it('shows buyer and vendor the pending request and confirmed redelivery', async () => {
    const order = await orderFor([world.a]);
    const trackingNumber = unique();
    await call('PATCH', `/suborders/${order.subOrders[0].id}/status`, world.a.owner, 200, { status: 'SHIPPED', trackingId: trackingNumber });
    const shipment = (await call('GET', `/orders/${order.id}`, world.customer, 200)).subOrders[0].shipment;
    await call('PATCH', `/shipping/admin/shipments/${shipment.id}/status`, world.admin, 200, { status: 'FAILED', reason: 'Buyer unavailable' });
    const path = `/shipping/tracking/${trackingNumber}`;
    const date = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const requested = await call('POST', `${path}/reschedule`, world.customer, 200, { date, window: 'MORNING' });
    assert.equal(requested.status, 'FAILED');
    assert.equal(requested.redeliveryConfirmedAt, null);
    const queuePath = '/shipping/admin/redeliveries';
    const queue = await call('GET', queuePath, world.admin, 200);
    const slot = queue.find((row: { id: string }) => row.id === shipment.id)?.preferredRedeliverySlot;
    assert.equal(slot, requested.preferredRedeliverySlot);
    const confirm = `${queuePath}/${shipment.id}/confirm`;
    await call('POST', confirm, world.a.owner, 403, { slot });
    await call('POST', confirm, world.admin, 422, { slot: 'stale slot' });
    await call('POST', confirm, world.admin, 200, { slot });
    for (const actor of [world.customer, world.a.owner]) {
      const tracking = await call('GET', path, actor, 200);
      assert.equal(tracking.status, 'IN_TRANSIT');
      assert.ok(tracking.redeliveryConfirmedAt);
      assert.equal(tracking.preferredRedeliverySlot, slot);
    }
    const after = await call('GET', queuePath, world.admin, 200);
    assert.ok(!after.some((row: { id: string }) => row.id === shipment.id));
    assert.ok((await call('GET', `/orders/${order.id}`, world.customer, 200)).subOrders[0].shipment.redeliveryConfirmedAt);
    const sellerOrders = await call('GET', '/suborders', world.a.owner, 200);
    assert.ok(sellerOrders.find((row: { orderId: string }) => row.orderId === order.id).shipment.redeliveryConfirmedAt);
  });

  it('accepts a new rating after reopen and sends each ticket event to the right portal', async () => {
    const settings = await settingsService.getPlatformSettings();
    for (const [reporter, portal] of [[world.a.owner, '/vendor/dashboard/support-tickets/'], [world.customer, '/support/tickets/']] as const) {
      const ticket = await call('POST', '/support-tickets', reporter, 201, { subject: 'Feedback cycle', description: 'Please review shipping.', category: 'OTHER' });
      const path = `/support-tickets/${ticket.id}`;
      await call('POST', `${path}/messages`, world.admin, 200, { body: 'Here is an update.' });
      await call('POST', `${path}/resolve`, world.admin, 200);
      await call('POST', `${path}/rate`, reporter, 200, { rating: 2 });
      const reopened = await call('POST', `${path}/reopen`, reporter, 200);
      assert.equal(reopened.customerSatisfactionRating, null);
      await call('POST', `${path}/resolve`, world.admin, 200);
      assert.equal((await call('POST', `${path}/rate`, reporter, 200, { rating: 5 })).customerSatisfactionRating, 5);
      await call('POST', `${path}/rate`, reporter, 422, { rating: 4 });
      const audited = await rows<{ rating: string }>(`SELECT metadata->>'previousRating' AS rating FROM audit_logs WHERE "entityId" = :id AND action = 'SUPPORT_TICKET_REOPENED'`, { id: ticket.id });
      assert.equal(audited[0]?.rating, '2');
      await processReopenWindowReminders(new Date(Date.now() + (settings.ticketReopenWindowDays - 0.5) * 86_400_000));
      await notifyTicketAutoClosed(ticket.id);
      for (const kind of ['TICKET_REPLIED', 'TICKET_RESOLVED', 'TICKET_REOPEN_WINDOW_ENDING', 'TICKET_AUTO_CLOSED']) {
        assert.equal(new URL((await notification(reporter.id, kind, ticket.id)).actionUrl!).pathname, `${portal}${ticket.id}`);
      }
    }
  });

  it('captures safe page context, unassigns explicitly, and shares linked progress without granting access', async () => {
    const origin = new URL(env.CLIENT_URL).origin;
    const submit = async (actor: Actor, prefix: string) => world.expectStatus(await world.call('POST', '/bug-reports', actor, {
      title: 'Checkout display issue', description: 'The page is not updating.',
    }, { 'x-page-url': `${origin}${prefix}?private=sample#fragment`, referer: `${origin}/support/bug-reports/new` }), 201, 'report').data;
    const canonical = await submit(world.customer, '/orders/tracking');
    const duplicate = await submit(world.a.owner, '/vendor/dashboard/orders');
    assert.equal(canonical.pageUrl, `${origin}/orders/tracking`);
    assert.equal(duplicate.pageUrl, `${origin}/vendor/dashboard/orders`);
    const path = `/bug-reports/${canonical.id}`;
    const triage = { severity: 'MEDIUM', affectedModule: 'ORDERS' };
    await call('POST', `${path}/triage`, world.admin, 200, { ...triage, assignedToId: world.admin.id });
    assert.equal((await call('POST', `${path}/assignment`, world.admin, 200, triage)).assignedToId, world.admin.id);
    assert.equal((await call('POST', `${path}/assignment`, world.admin, 200, { ...triage, assignedToId: null })).assignedToId, null);
    const linked = `/bug-reports/${duplicate.id}`;
    await call('POST', `${linked}/duplicate`, world.admin, 200, { duplicateOf: canonical.id });
    await call('POST', `${path}/status`, world.admin, 200, { status: 'IN_PROGRESS' });
    assert.equal((await call('GET', linked, world.a.owner, 200)).duplicateOfStatus, 'IN_PROGRESS');
    await call('GET', path, world.a.owner, 403);
    const progress = await notification(world.a.owner.id, 'BUG_REPORT_DUPLICATE_PROGRESS', duplicate.id);
    assert.equal(new URL(progress.actionUrl!).pathname, `/vendor/dashboard/bug-reports/${duplicate.id}`);
    assert.equal(progress.linkedStatus, 'in progress');
  });
});
