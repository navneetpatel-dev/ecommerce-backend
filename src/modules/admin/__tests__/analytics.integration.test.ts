import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Review } from '@database/models';
import { istDateString, istStartOfDay } from '@modules/pricing/istCalendar';
import {
  rows, SKIP_ON_DEV_DB, startCatalogWorld, unique,
  type Actor, type CatalogWorld, type Json, type TestVendor,
} from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

async function request(method: string, path: string, actor: Actor, body?: unknown) {
  const reply = await world.call(method, path, actor, body);
  assert.ok(reply.status < 300, `${method} ${path}: ${reply.status} ${reply.text}`);
  return reply.data;
}

async function buy(sellers: TestVendor[], prices = sellers.map(() => 700)) {
  const category = await world.category({ returnWindowDays: 30 });
  const products = [];
  for (const [index, seller] of sellers.entries()) {
    const product = await world.liveProduct(seller, {
      categoryId: category.id, price: prices[index]!, stock: 3, product: { codEnabled: true },
    });
    products.push(product);
    await request('POST', '/cart/items', world.customer, { variantId: product.variantId, quantity: 1 });
  }
  const { orderId } = await request('POST', '/checkout', world.customer, {
    shippingAddressId: world.addressId, paymentMethod: 'COD',
  });
  return { order: await orderDetail(orderId), products };
}

function orderDetail(id: string) {
  return request('GET', '/orders/' + id, world.customer);
}

async function deliver(orderId: string, part: Json, seller: TestVendor) {
  await request('PATCH', '/suborders/' + part.id + '/status', seller.owner, { status: 'SHIPPED', trackingId: unique() });
  const shipped = (await orderDetail(orderId)).subOrders.find((p: Json) => p.id === part.id).shipment;
  await request('PATCH', '/shipping/admin/shipments/' + shipped.id + '/status', world.admin, {
    status: 'DELIVERED', codCollected: true,
  });
  return shipped;
}

function vendorDashboard(seller: TestVendor) {
  return request('GET', '/vendors/dashboard/analytics', seller.owner);
}

const reportPath = (name: string, from: string, to = from) =>
  `/reports/run/${name}?from=${from}&to=${to}`;

describe('Analytics from checkout through settlement', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => { world = await startCatalogWorld(); });
  after(async () => { await world?.close(); });

  it('reconciles two sellers to one platform order and isolates their dashboard data', async () => {
    const [alpha, beta] = await Promise.all([world.createVendor(), world.createVendor()]);
    const platform = () => request('GET', '/admin/analytics/platform', world.admin);
    // Other suites place orders today. A historical day isolates this order's report and chart deltas.
    const orderDate = new Date(istStartOfDay(new Date()).getTime() - 22 * 86_400_000 + 1_000);
    const day = istDateString(orderDate);
    const isDay = (row: Json) => row.date === day;
    const report = () => request('GET', reportPath('platform-analytics', day), world.admin);
    const paidGmv = (result: Json) => result.rows.find((row: Json) => row.metric === 'Paid GMV (in range)').value;
    const before = await platform();
    const beforePaidGmv = paidGmv(await report());
    const { order, products } = await buy([alpha, beta], [1200, 1800]);
    await rows('UPDATE orders SET "createdAt" = :orderDate WHERE id = :id RETURNING id', { orderDate, id: order.id });
    const a = await vendorDashboard(alpha);
    const b = await vendorDashboard(beta);
    const paid = await platform();
    assert.equal(paidGmv(await report()), beforePaidGmv);
    assert.equal(paid.orderVolume.find(isDay).count - (before.orderVolume.find(isDay)?.count ?? 0), 1);
    assert.equal(paid.orderVolume.find(isDay).revenue - (before.orderVolume.find(isDay)?.revenue ?? 0), 3000);
    assert.deepEqual(a.topProducts, [{ id: products[0]!.id, name: products[0]!.name, unitsSold: 1, revenue: 1200 }]);
    assert.deepEqual(b.topProducts, [{ id: products[1]!.id, name: products[1]!.name, unitsSold: 1, revenue: 1800 }]);
    assert.equal(a.revenue.find(isDay).amount, 1200);
    assert.equal(b.revenue.find(isDay).amount, 1800);
    const betaPath = '/vendors/' + beta.id + '/dashboard/analytics';
    assert.deepEqual(await request('GET', betaPath, world.admin), b);
    assert.equal((await world.call('GET', betaPath, alpha.owner)).status, 403);
    assert.equal((await world.call('GET', '/admin/analytics/platform', alpha.owner)).status, 403);
    assert.deepEqual(await request('GET', '/vendors/dashboard/analytics?vendorId=' + beta.id, alpha.owner), a);

    for (const seller of [alpha, beta]) {
      await deliver(order.id, order.subOrders.find((part: Json) => part.vendorId === seller.id), seller);
      const { fulfillmentSLA } = await vendorDashboard(seller);
      assert.equal(fulfillmentSLA.deliveredCount, 1);
      assert.equal(fulfillmentSLA.onTimePercent, 100);
    }
    assert.equal(paidGmv(await report()) - beforePaidGmv, 3000);
  });

  it('exports only statuses and approved ratings for records created in the selected IST period', async () => {
    const date = new Date(istStartOfDay(new Date()).getTime() - 100 * 86_400_000);
    const previous = new Date(date.getTime() - 1);
    const day = istDateString(date);
    const query = () => request('GET', reportPath('platform-analytics', day), world.admin);
    const before = await query();
    const { order: inRange, products: inProducts } = await buy([world.a]);
    const { order: outside, products: outProducts } = await buy([world.b]);
    const { order: rejected, products: rejectedProducts } = await buy([world.b]);
    const res = await Promise.all([
      rows('UPDATE orders SET "createdAt" = :date WHERE id = :id RETURNING id', { date, id: inRange.id }),
      rows('UPDATE orders SET "createdAt" = :previous WHERE id = :id RETURNING id', { previous, id: outside.id }),
    ]);
    assert.equal(res.flat().length, 2);
    for (const [order, product, submitted, rating, status] of [
      [inRange, inProducts[0], date, 2, 'APPROVED'], [outside, outProducts[0], previous, 4, 'APPROVED'],
      [rejected, rejectedProducts[0], date, 5, 'REJECTED'],
    ]) {
      const item = order.subOrders[0].items[0];
      const review = await Review.create({
        productId: product.id, userId: world.customer.id, orderItemId: item.id, rating, status,
      } as never);
      await rows('UPDATE reviews SET "createdAt" = :submitted WHERE id = :id RETURNING id', { submitted, id: review.id });
    }
    const report = await query();
    const get = (result: Json, metric: string) => Number(result.rows.find((row: Json) => row.metric === metric)?.value ?? 0);
    const change = (metric: string) => get(report, metric) - get(before, metric);
    assert.equal(change(`Checkout order status ${inRange.status} (created in range)`), 1);
    assert.equal(change('Checkout payment status PENDING (created in range)'), 1);
    assert.deepEqual([1, 2, 3, 4, 5].map(rating => change(`Approved reviews rated ${rating}/5 (submitted in range)`)), [0, 1, 0, 0, 0]);
  });

  it('counts collected COD per parcel, with pending orders still counted as orders', async () => {
    const empty = (await vendorDashboard(world.b)).fulfillmentSLA;
    assert.deepEqual(empty, { targetHours: 72, deliveredCount: 0, latePercent: null, onTimePercent: null });
    const { order } = await buy([world.a, world.b]);
    const orderedAt = new Date(istStartOfDay(new Date()).getTime() - 90 * 86_400_000 + 1_000);
    await rows('UPDATE orders SET "createdAt" = :orderedAt WHERE id = :id RETURNING id', { orderedAt, id: order.id });
    const date = istDateString(orderedAt);
    const snapshot = async () => {
      const { rows } = await request('GET', reportPath('customer-analytics', date), world.admin);
      return rows.find((row: Json) => row.userId === world.customer.id);
    };

    assert.equal((await snapshot()).totalSpent, 0);
    assert.equal((await snapshot()).orderCount, 1);
    const first = order.subOrders.find((part: Json) => part.vendorId === world.a.id);
    const second = order.subOrders.find((part: Json) => part.vendorId === world.b.id);
    const collected = await deliver(order.id, first, world.a);
    assert.ok(Number(collected.codAmount) > 0);
    assert.equal((await orderDetail(order.id)).paymentStatus, 'PENDING');
    assert.equal((await snapshot()).totalSpent, Number(collected.codAmount));
    await deliver(order.id, second, world.b);
    assert.equal((await orderDetail(order.id)).paymentStatus, 'PAID');
    assert.equal((await snapshot()).totalSpent, Number(order.totalAmount));
  });

  it('reconciles daily GMV orders and the export total while separately counting cancelled orders', async () => {
    const oldDay = new Date(istStartOfDay(new Date()).getTime() - 26 * 86_400_000 + 1_000);
    const date = istDateString(oldDay);
    const analytics = () => request('GET', reportPath('platform-analytics', date), world.admin);
    const initial = await analytics();
    const { order } = await buy([world.a]);
    const { order: cancelled } = await buy([world.a]);
    await request('POST', '/orders/' + cancelled.id + '/cancel', world.customer);
    await rows('UPDATE orders SET "createdAt" = :oldDay WHERE id IN (:ids) RETURNING id',
      { oldDay, ids: [order.id, cancelled.id] });

    const current = await analytics();
    const metric = (report: Json, name: string) => report.rows.find((row: Json) => row.metric === name)?.value ?? 0;
    const gmv = 'GMV orders (in range)';
    const placed = 'Placed orders (in range, includes cancellations)';
    assert.equal(metric(current, gmv) - metric(initial, gmv), 1);
    assert.equal(metric(current, placed) - metric(initial, placed), 2);
    assert.equal(metric(current, `GMV orders ${date}`) - metric(initial, `GMV orders ${date}`), 1);
    assert.equal(metric(current, gmv), current.rows.filter((row: Json) => /^GMV orders \d/.test(row.metric))
      .reduce((total: number, row: Json) => total + row.value, 0));
    const dashboard = await request('GET', '/admin/analytics/platform', world.admin);
    assert.equal(dashboard.orderVolume.find((row: Json) => row.date === date).count, metric(current, `GMV orders ${date}`));
  });

  it('measures delivery from placement against 72 hours using recorded delivery times', async () => {
    const { order } = await buy([world.a]);
    const part = order.subOrders[0];
    const before = (await vendorDashboard(world.a)).fulfillmentSLA;
    const shipment = await deliver(order.id, part, world.a);
    const createdAt = new Date(Date.now() - 5 * 86_400_000);
    await rows('UPDATE sub_orders SET "createdAt" = :createdAt WHERE id = :id RETURNING id', { createdAt, id: part.id });
    await rows(`UPDATE shipments SET "shippedAt" = :createdAt::timestamptz + INTERVAL '1 day'
      WHERE id = :id RETURNING id`, { createdAt, id: shipment.id });
    const late = (await vendorDashboard(world.a)).fulfillmentSLA;
    assert.equal(late.targetHours, 72);
    assert.equal(late.deliveredCount, before.deliveredCount + 1);
    assert.ok(late.latePercent > before.latePercent);
    await rows('UPDATE shipments SET "deliveredAt" = NULL WHERE id = :id RETURNING id', { id: shipment.id });
    const withoutTimestamp = (await vendorDashboard(world.a)).fulfillmentSLA;
    assert.equal(withoutTimestamp.deliveredCount, before.deliveredCount);
  });

  it('removes a fully refunded product from the rankings without changing the other vendor', async () => {
    const { order, products } = await buy([world.a, world.b]);
    const first = order.subOrders.find((part: Json) => part.vendorId === world.a.id);
    await deliver(order.id, first, world.a);
    await deliver(order.id, order.subOrders.find((part: Json) => part.vendorId === world.b.id), world.b);
    const secondBefore = (await vendorDashboard(world.b)).topProducts;
    assert.ok((await vendorDashboard(world.a)).topProducts.some((product: Json) => product.id === products[0]!.id));
    const ret = await request('POST', '/returns', world.customer, {
      orderItemId: first.items[0].id, reasonCode: 'DAMAGED', reason: 'Damaged in shipment', returnQuantity: 1, type: 'REFUND',
    });
    for (const status of ['APPROVED', 'PICKUP_SCHEDULED', 'RECEIVED']) {
      await request('PATCH', '/returns/' + ret.id + '/transition', world.admin, { status });
    }
    assert.equal((await request('GET', '/returns/' + ret.id, world.customer)).refundStatus, 'COMPLETED');
    assert.ok(!(await vendorDashboard(world.a)).topProducts.some((product: Json) => product.id === products[0]!.id));
    assert.deepEqual((await vendorDashboard(world.b)).topProducts, secondBefore);
  });
  it('shows pending support, return and RTO work and drops resolved items', async () => {
    const platform = () => request('GET', '/admin/analytics/platform', world.admin);
    const { order } = await buy([world.a, world.b]);
    const first = order.subOrders.find((part: Json) => part.vendorId === world.a.id);
    const second = order.subOrders.find((part: Json) => part.vendorId === world.b.id);
    await deliver(order.id, first, world.a);
    const ret = await request('POST', '/returns', world.customer, {
      orderItemId: first.items[0].id, reasonCode: 'DAMAGED', reason: 'Damaged on delivery', type: 'REFUND',
    });
    const ticket = await request('POST', '/support-tickets', world.customer, {
      subject: 'Delivery help', description: 'Please look at the delivery status.', category: 'OTHER',
    });
    await request('PATCH', '/suborders/' + second.id + '/status', world.b.owner, {
      status: 'SHIPPED', trackingId: unique(),
    });
    const shipment = (await orderDetail(order.id)).subOrders.find((part: Json) => part.id === second.id).shipment;
    const updateShipment = (status: string) => request('PATCH', '/shipping/admin/shipments/' + shipment.id + '/status',
      world.admin, { status, reason: 'Parcel could not be delivered' });
    await updateShipment('RTO_INITIATED');
    const queues = async () => (await rows(`
      WITH returns AS (
        SELECT id FROM return_requests WHERE "deletedAt" IS NULL
          AND status IN ('REQUESTED', 'APPROVED', 'PICKUP_SCHEDULED', 'RECEIVED')
      ), tickets AS (
        SELECT id FROM support_tickets WHERE "deletedAt" IS NULL
          AND status IN ('OPEN', 'IN_PROGRESS', 'REOPENED')
      ), shipments_in_rto AS (
        SELECT id FROM shipments WHERE "deletedAt" IS NULL AND status = 'RTO_INITIATED'
      )
      SELECT (SELECT COUNT(*)::int FROM returns) AS "pendingReturns",
        (SELECT COUNT(*)::int FROM tickets) AS "openTickets",
        (SELECT COUNT(*)::int FROM shipments_in_rto) AS "pendingRto",
        EXISTS (SELECT FROM returns WHERE id = :returnId) AS "hasReturn",
        EXISTS (SELECT FROM tickets WHERE id = :ticketId) AS "hasTicket",
        EXISTS (SELECT FROM shipments_in_rto WHERE id = :shipmentId) AS "hasShipment"
    `, { returnId: ret.id, ticketId: ticket.id, shipmentId: shipment.id }))[0];

    async function assertQueueMembership(expected: boolean) {
      // Compare a stable read around the request so other test files can update their queues.
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const before = await queues();
        const actual = await platform();
        const after = await queues();
        if (JSON.stringify(before) !== JSON.stringify(after)) continue;
        assert.deepEqual(
          [after.hasReturn, after.hasTicket, after.hasShipment],
          [expected, expected, expected],
        );
        for (const key of ['pendingReturns', 'openTickets', 'pendingRto']) {
          assert.equal(actual[key], after[key], key);
        }
        return;
      }
      assert.fail('Could not get a stable snapshot of the platform queues');
    }

    await assertQueueMembership(true);

    await request('PATCH', '/returns/' + ret.id + '/transition', world.admin, {
      status: 'REJECTED', rejectionReason: 'The request could not be substantiated',
    });
    await request('POST', '/support-tickets/' + ticket.id + '/resolve', world.customer);
    await updateShipment('RTO_DELIVERED');
    await assertQueueMembership(false);
  });

});
