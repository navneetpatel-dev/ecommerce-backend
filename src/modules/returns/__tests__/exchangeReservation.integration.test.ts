import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

/**
 * An exchange's replacement is held from the moment it is approved, so it cannot sell out before
 * the old item is picked up, and goes back on sale if the exchange is called off.
 */
let world: CatalogWorld;

type Request = { returnId: string; variantId: string };

/** A delivered one-piece order with `left` units still on the shelf, and a request to return it. */
async function requestFor(left: number, type: 'EXCHANGE' | 'REFUND' = 'EXCHANGE'): Promise<Request> {
  const product = await world.liveProduct(world.a, { price: 500, stock: left + 1 });
  await rows('DELETE FROM cart_items WHERE "cartId" IN (SELECT id FROM carts WHERE "userId" = :id) RETURNING id', { id: world.customer.id });
  world.expectStatus(await world.call('POST', '/cart/items', world.customer, { variantId: product.variantId, quantity: 1 }), 201, 'cart');
  const order = world.expectStatus(
    await world.call('POST', '/checkout', world.customer,
      { shippingAddressId: world.addressId, billingAddressId: world.addressId, paymentMethod: 'COD' }, { 'idempotency-key': world.requestId() }),
    201, 'order',
  ).data;
  const [line] = await rows<{ orderItemId: string; subOrderId: string }>(
    'SELECT oi.id AS "orderItemId", s.id AS "subOrderId" FROM order_items oi JOIN sub_orders s ON s.id = oi."subOrderId" WHERE s."orderId" = :id',
    { id: order.orderId },
  );
  await rows(`UPDATE sub_orders SET status = 'DELIVERED', "updatedAt" = NOW() WHERE id = :id RETURNING id`, { id: line!.subOrderId });
  const created = world.expectStatus(
    await world.call('POST', '/returns', world.customer, { orderItemId: line!.orderItemId, reasonCode: 'DAMAGED', reason: 'Arrived cracked', type }),
    201, 'return',
  );
  return { returnId: created.data.id, variantId: product.variantId };
}

const move = (request: Request, status: string, rejectionReason?: string) =>
  world.call('PATCH', `/returns/${request.returnId}/transition`, world.admin, { status, rejectionReason });
const stockOf = async (request: Request) =>
  (await rows<{ stock: number }>('SELECT stock FROM product_variants WHERE id = :id', { id: request.variantId }))[0]!.stock;
const historyOf = async (request: Request) =>
  (await rows<Json>(
    `SELECT reason, "quantityBefore", "quantityAfter" FROM stock_movements WHERE "variantId" = :id AND "referenceType" = 'ReturnRequest' ORDER BY "createdAt"`,
    { id: request.variantId },
  )).map((row) => [row.reason, row.quantityBefore, row.quantityAfter]);

describe('exchange replacement stock', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  it('is held at approval and not taken again at pickup', async () => {
    const request = await requestFor(1);
    assert.equal(await stockOf(request), 1, 'asking holds nothing');
    world.expectStatus(await move(request, 'APPROVED'), 200, 'approve');
    assert.equal(await stockOf(request), 0);
    // Nobody else can buy the held unit.
    const late = await world.call('POST', '/cart/items', world.customer, { variantId: request.variantId, quantity: 1 });
    assert.equal(late.status, 409, late.text);
    world.expectStatus(await move(request, 'PICKUP_SCHEDULED'), 200, 'schedule');
    world.expectStatus(await move(request, 'RECEIVED'), 200, 'received');
    assert.equal(await stockOf(request), 0);
    assert.deepEqual(await historyOf(request), [['EXCHANGE_RESERVED', 1, 0]]);
  });

  it('cannot be approved when there is nothing to hold', async () => {
    const request = await requestFor(0);
    const reply = await move(request, 'APPROVED');
    assert.equal(reply.status, 422, reply.text);
    assert.equal(reply.error.message, ERROR_MESSAGES.EXCHANGE_OUT_OF_STOCK);
    const [row] = await rows<{ status: string }>('SELECT status FROM return_requests WHERE id = :id', { id: request.returnId });
    assert.equal(row!.status, 'REQUESTED');
  });

  it('goes back on sale when an approved exchange is rejected, before or after the pickup is booked', async () => {
    for (const booked of [false, true]) {
      const request = await requestFor(1);
      world.expectStatus(await move(request, 'APPROVED'), 200, 'approve');
      if (booked) world.expectStatus(await move(request, 'PICKUP_SCHEDULED'), 200, 'schedule');
      assert.equal((await move(request, 'REJECTED')).status, 422, 'a reason is required');
      world.expectStatus(await move(request, 'REJECTED', 'Customer kept the item'), 200, 'call off');
      assert.equal(await stockOf(request), 1);
      assert.deepEqual(await historyOf(request), [['EXCHANGE_RESERVED', 1, 0], ['EXCHANGE_RELEASED', 0, 1]]);
    }
  });

  it('holds nothing for an exchange rejected before approval', async () => {
    const request = await requestFor(1);
    world.expectStatus(await move(request, 'REJECTED', 'Not eligible'), 200, 'reject');
    assert.equal(await stockOf(request), 1);
    assert.deepEqual(await historyOf(request), []);
  });

  it('takes the stock at pickup for an exchange approved before holding began', async () => {
    const request = await requestFor(1);
    await rows(`UPDATE return_requests SET status = 'PICKUP_SCHEDULED' WHERE id = :id RETURNING id`, { id: request.returnId });
    world.expectStatus(await move(request, 'RECEIVED'), 200, 'received');
    assert.equal(await stockOf(request), 0);
    assert.deepEqual(await historyOf(request), [['EXCHANGE_RESERVED', 1, 0]]);
  });

  it('leaves a refund return as it was: it cannot be rejected after approval', async () => {
    const request = await requestFor(1, 'REFUND');
    world.expectStatus(await move(request, 'APPROVED'), 200, 'approve');
    assert.equal(await stockOf(request), 1);
    assert.equal((await move(request, 'REJECTED', 'Changed our mind')).status, 422);
  });
});
