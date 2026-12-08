import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, startCatalogWorld, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
const WHY = 'Phone order for the customer';
const get = async (path: string) => world.expectStatus(await world.call('GET', path, world.admin), 200, path);
const keys = (row: object) => Object.keys(row).sort();

describe("the store page's lean lists", { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  it('returns only what each row shows, and agrees with the general lists', async () => {
    const product = await world.liveProduct(world.a, { price: 400, stock: 5 });
    const base = `/users/${world.customer.id}`;
    world.expectStatus(await world.call('POST', `${base}/cart/items`, world.admin, { variantId: product.variantId, quantity: 2, reason: WHY }), 200, 'add');
    world.expectStatus(await world.call('POST', `${base}/assisted-orders`, world.admin, { shippingAddressId: world.addressId, payWith: 'COD', reason: WHY }), 201, 'order');

    const orders = (await get(`/vendors/${world.a.id}/order-list?page=1&limit=100`)).data;
    const general = (await get(`/suborders?vendorId=${world.a.id}&page=1&limit=100`)).data;
    assert.deepEqual(orders.map((o: { id: string }) => o.id), general.map((o: { id: string }) => o.id), 'the same parts in the same order');
    assert.equal(orders[0].subtotal, general[0].subtotal);
    assert.equal(orders[0].itemCount, general[0].items.length);
    assert.deepEqual(keys(orders[0]), ['createdAt', 'id', 'itemCount', 'orderId', 'orderReference', 'status', 'subtotal']);

    const products = (await get(`/vendors/${world.a.id}/product-list?page=1&limit=100&status=LIVE`)).data;
    const mine = products.find((p: { id: string }) => p.id === product.id);
    assert.ok(mine?.sku);
    assert.equal(mine.basePrice, 400);
    assert.deepEqual(keys(mine), ['basePrice', 'createdAt', 'id', 'name', 'sku', 'status']);

    const payouts = await get(`/vendors/${world.a.id}/payout-list?page=1&limit=10`);
    assert.ok(Array.isArray(payouts.data));
  });

  it('is for admins only and refuses unknown filters', async () => {
    for (const path of ['order-list', 'product-list', 'payout-list']) {
      assert.equal((await world.call('GET', `/vendors/${world.a.id}/${path}`, world.customer)).status, 403);
      assert.equal((await world.call('GET', `/vendors/${world.a.id}/${path}`, world.a.owner)).status, 403);
      assert.equal((await world.call('GET', `/vendors/${world.a.id}/${path}?status=NOPE`, world.admin)).status, 422);
    }
  });
});
