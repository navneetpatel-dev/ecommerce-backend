import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
let department: { id: string };
let product: { id: string };

/** A coupon aimed at a department covers everything shelved under it, however deep. */
describe('coupons and subcategories', { skip: SKIP_ON_DEV_DB }, () => {
  const codes: Record<'included' | 'excluded' | 'elsewhere', string> = {} as never;

  before(async () => {
    world = await startCatalogWorld();
    department = await world.category();
    const aisle = await world.category({ parentId: department.id });
    const shelf = await world.category({ parentId: aisle.id });
    const other = await world.category();
    product = await world.liveProduct(world.a, { categoryId: shelf.id, price: 1000 });

    const create = async (extra: Record<string, unknown>) => {
      const code = `SUB${unique()}`.toUpperCase();
      world.expectStatus(
        await world.call('POST', '/coupons', world.admin, {
          code, type: 'PERCENTAGE', value: 10, status: 'ACTIVE', showInOffers: true, priority: 1000,
          startDate: new Date(Date.now() - 1000).toISOString(), endDate: new Date(Date.now() + 86_400_000).toISOString(), ...extra,
        }),
        201, 'coupon',
      );
      return code;
    };
    codes.included = await create({ applicableScope: { type: 'category', ids: [department.id] } });
    codes.excluded = await create({ applicableScope: { type: 'all', ids: [] }, excludedItems: { categoryIds: [department.id] } });
    codes.elsewhere = await create({ applicableScope: { type: 'category', ids: [other.id] } });

    await rows('DELETE FROM cart_items WHERE "cartId" IN (SELECT id FROM carts WHERE "userId" = :id) RETURNING id', { id: world.customer.id });
    const [variant] = await rows<{ id: string }>('SELECT id FROM product_variants WHERE "productId" = :id', { id: product.id });
    world.expectStatus(await world.call('POST', '/cart/items', world.customer, { variantId: variant!.id, quantity: 1 }), 201, 'cart');
  });
  after(async () => {
    // Left active they would be offered to every other test's carts.
    await rows("UPDATE coupons SET status = 'ARCHIVED' WHERE code IN (:codes) RETURNING id", { codes: Object.values(codes) });
    await world.close();
  });

  const apply = async (code: string) => {
    const reply = await world.call('POST', '/coupons/apply', world.customer, { code });
    await world.call('DELETE', '/coupons/remove', world.customer);
    return reply;
  };

  it('applies a coupon on a parent category to an item two levels below', async () => {
    const reply = await apply(codes.included);
    assert.equal(reply.status, 200, reply.text);
  });

  it('does not discount an item below an excluded category', async () => {
    const reply = await apply(codes.excluded);
    assert.notEqual(reply.status, 200, reply.text);
    assert.equal(reply.error.code, 'COUPON_SCOPE', reply.text);
  });

  it('still refuses a coupon for a different category', async () => {
    assert.equal((await apply(codes.elsewhere)).error?.code, 'COUPON_SCOPE');
  });

  it('advertises exactly the same coupons on the product page and in the cart', async () => {
    for (const reply of [
      await world.call('GET', `/coupons/eligible-public?productId=${product.id}&limit=20`),
      await world.call('GET', '/coupons/eligible?limit=20', world.customer),
    ]) {
      assert.equal(reply.status, 200, reply.text);
      const offered = JSON.stringify(reply.data as Json);
      assert.ok(offered.includes(codes.included), offered);
      assert.ok(!offered.includes(codes.excluded) && !offered.includes(codes.elsewhere), offered);
    }
  });
});
