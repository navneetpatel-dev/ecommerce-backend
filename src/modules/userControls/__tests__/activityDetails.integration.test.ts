import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, startCatalogWorld, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
const WHY = 'Customer asked support to place this order by phone';

type Entry = {
  action: string;
  metadata: { what?: string };
  details: { facts: { key: string; value: unknown }[]; products: { name: string; sellerName: string | null; sku: string | null; quantity: number | null }[] };
};
const fact = (entry: Entry, key: string) => entry.details.facts.find((f) => f.key === key)?.value;

describe('activity history details', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  const post = async (path: string, body: unknown, status = 200) => world.expectStatus(await world.call('POST', path, world.admin, body), status, path);

  it('names the product of a cart change, even after the line is gone, and lists what an order held', async () => {
    const customer = await world.createActor('CUSTOMER');
    const product = await world.liveProduct(world.a, { price: 500, stock: 5 });
    const base = `/users/${customer.id}`;

    const added = await post(`${base}/cart/items`, { variantId: product.variantId, quantity: 2, reason: WHY });
    const itemId = added.data.items[0].id as string;
    world.expectStatus(await world.call('DELETE', `${base}/cart/items/${itemId}`, world.admin, { reason: WHY }), 200, 'remove');
    const coupon = world.expectStatus(await world.call('POST', `${base}/support-coupon`, world.admin, { type: 'PERCENTAGE', value: 10, reason: WHY }), 201, 'promo');
    assert.ok(coupon.data);

    const history = world.expectStatus(await world.call('GET', `${base}/activity?page=1&limit=20`, world.admin), 200, 'activity').data as Entry[];
    for (const what of ['ADD', 'REMOVE']) {
      const entry = history.find((e) => e.action === 'CUSTOMER_CART_EDITED_BY_ADMIN' && e.metadata.what === what)!;
      assert.equal(entry.details.products[0]?.name, product.name, what);
      assert.ok(entry.details.products[0]?.sku && entry.details.products[0]?.sellerName, `${what} names the SKU and seller`);
      assert.equal(entry.details.products[0]?.quantity, 2, what);
    }
    const promo = history.find((e) => e.action === 'SUPPORT_COUPON_ISSUED')!;
    assert.equal(fact(promo, 'couponPercent'), 10);
    assert.equal(fact(promo, 'couponUsed'), 0);
    assert.ok(fact(promo, 'couponExpires'));
  });

  it('gives an order entry its number, total and items', async () => {
    const customer = world.customer;
    const product = await world.liveProduct(world.a, { price: 500, stock: 5 });
    const base = `/users/${customer.id}`;
    await post(`${base}/cart/items`, { variantId: product.variantId, quantity: 1, reason: WHY });
    await post(`${base}/assisted-orders`, { shippingAddressId: world.addressId, payWith: 'COD', reason: WHY }, 201);

    const history = world.expectStatus(await world.call('GET', `${base}/activity?page=1&limit=20`, world.admin), 200, 'activity').data as Entry[];
    const order = history.find((e) => e.action === 'ORDER_PLACED_BY_ADMIN')!;
    assert.match(String(fact(order, 'orderNumber')), /^[0-9A-F]{8}$/);
    assert.ok(Number(fact(order, 'orderTotal')) > 0);
    assert.ok(order.details.products.some((p) => p.name === product.name && p.quantity === 1));
    assert.equal((await world.call('GET', `${base}/activity?page=1&limit=20`, world.customer)).status, 403);
  });
});
