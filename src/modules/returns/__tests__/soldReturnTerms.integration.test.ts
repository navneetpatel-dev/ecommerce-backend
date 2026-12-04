import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { subOrdersInReturnWindow } from '@modules/payouts/returnWindowHold';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

type Bought = { orderId: string; orderItemId: string; subOrderId: string; productId: string; categoryId: string };

/** The return terms are the ones the customer bought under, whatever the catalog does later. */
describe('return terms of a sold item', { skip: SKIP_ON_DEV_DB }, () => {
  let returnable: Bought;
  let final: Bought;

  async function buyAndDeliver(returnWindowDays: number): Promise<Bought> {
    const category = await world.category({ returnWindowDays });
    const product = await world.liveProduct(world.a, { categoryId: category.id, price: 500 });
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
    return { orderId: order.orderId, ...line!, productId: product.id, categoryId: category.id };
  }

  const changeRules = async (bought: Bought, days: number, moveTo: number) => {
    const elsewhere = await world.category({ returnWindowDays: moveTo });
    await rows('UPDATE categories SET "returnWindowDays" = :days WHERE id = :id RETURNING id', { days, id: bought.categoryId });
    await rows('UPDATE products SET "categoryId" = :category WHERE id = :id RETURNING id', { category: elsewhere.id, id: bought.productId });
  };
  const lineView = async (bought: Bought) => {
    const reply = world.expectStatus(await world.call('GET', `/orders/${bought.orderId}`, world.customer), 200, 'order');
    return reply.data.subOrders.flatMap((part: Json) => part.items).find((item: Json) => item.id === bought.orderItemId);
  };
  const askToReturn = (bought: Bought) =>
    world.call('POST', '/returns', world.customer, { orderItemId: bought.orderItemId, reasonCode: 'DAMAGED', reason: 'Stopped working' });
  const tenDaysAfterDelivery = async (bought: Bought) =>
    (await subOrdersInReturnWindow([{ id: bought.subOrderId, deliveredAt: new Date(Date.now() - 10 * 86_400_000) }])).has(bought.subOrderId);

  before(async () => {
    world = await startCatalogWorld();
    returnable = await buyAndDeliver(30);
    final = await buyAndDeliver(0);
    await changeRules(returnable, 0, 0);
    await changeRules(final, 30, 30);
  });
  after(async () => {
    await world.close();
  });

  it('records the category and return window on the order line', async () => {
    const lines = await rows<{ categoryId: string; returnWindowDays: number }>(
      'SELECT "categoryId", "returnWindowDays" FROM order_items WHERE id IN (:ids) ORDER BY "returnWindowDays"',
      { ids: [returnable.orderItemId, final.orderItemId] },
    );
    assert.deepEqual(lines, [
      { categoryId: final.categoryId, returnWindowDays: 0 },
      { categoryId: returnable.categoryId, returnWindowDays: 30 },
    ]);
  });

  it('keeps holding the payout for the window the item was sold with', async () => {
    assert.equal(await tenDaysAfterDelivery(returnable), true);
    assert.equal(await tenDaysAfterDelivery(final), false);
  });

  it('still takes back what was sold as returnable, even after the product is deleted', async () => {
    await rows('UPDATE products SET "deletedAt" = NOW() WHERE id = :id RETURNING id', { id: returnable.productId });
    assert.equal((await lineView(returnable)).canReturn, true);
    assert.equal(await tenDaysAfterDelivery(returnable), true);
    const reply = await askToReturn(returnable);
    assert.equal(reply.status, 201, reply.text);
  });

  it('does not start taking back what was sold as final', async () => {
    assert.equal((await lineView(final)).canReturn, false);
    const reply = await askToReturn(final);
    assert.equal(reply.status, 422, reply.text);
    assert.equal(reply.error.message, ERROR_MESSAGES.RETURN_NOT_ALLOWED);
  });
});
