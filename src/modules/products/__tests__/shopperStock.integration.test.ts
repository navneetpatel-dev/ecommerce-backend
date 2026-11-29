import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type Actor, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

/** How much a seller holds is theirs: shoppers learn no more than one order line can take (99). */
let world: CatalogWorld;
let product: Awaited<ReturnType<CatalogWorld['liveProduct']>>;
let name: string;

/** Every stock figure anywhere in a response. */
function figures(value: Json, found: number[] = []): number[] {
  if (Array.isArray(value)) value.forEach((entry) => figures(entry, found));
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (/stock$|^maxQuantity$/i.test(key) && (typeof child === 'number' || typeof child === 'string')) found.push(Number(child));
      else figures(child, found);
    }
  }
  return found;
}

describe('stock shown to shoppers', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
    name = `Plentiful ${unique()}`;
    product = await world.liveProduct(world.a, { name, stock: 4321 });
    world.expectStatus(await world.call('POST', '/wishlist/items', world.customer, { productId: product.id }), 201, 'save');
    world.expectStatus(await world.call('POST', '/cart/items', world.customer, { variantId: product.variantId, quantity: 1 }), 201, 'cart');
  });
  after(async () => {
    await world.close();
  });

  const seen = async (path: string, who: Actor | null = null) => {
    const reply = world.expectStatus(await world.call('GET', path, who), 200, path);
    return figures(reply.data);
  };

  it('is at most 99 on every shop page', async () => {
    world.expectStatus(await world.call('POST', '/products/recently-viewed', world.customer, { productId: product.id }), 204, 'viewed');
    for (const [path, who] of [
      [`/products?categoryId=${product.categoryId}`, null],
      [`/products?categoryId=${product.categoryId}&view=shop`, world.a.owner],
      [`/products/${product.id}`, null],
      [`/products/slug/${product.slug}`, world.customer],
      [`/search?q=${encodeURIComponent(name)}`, null],
      ['/products/recently-viewed', world.customer],
      ['/wishlist', world.customer],
    ] as const) {
      const found = await seen(path, who);
      assert.ok(found.length > 0, `${path} states stock`);
      assert.ok(found.every((stock) => stock <= 99), `${path}: ${found.join(', ')}`);
      assert.ok(found.includes(99), `${path} says there is plenty`);
    }
    assert.ok((await seen('/cart', world.customer)).every((stock) => stock <= 99), 'cart');
  });

  it('carries none of the team\'s option fields in the wishlist', async () => {
    const reply = world.expectStatus(await world.call('GET', '/wishlist', world.customer), 200, 'wishlist');
    const text = JSON.stringify(reply.data);
    for (const field of ['lowStockAt', 'vendorId":"', 'createdBy', 'updatedBy']) {
      assert.ok(!JSON.stringify((reply.data.items ?? reply.data).map((item: Json) => item.product?.variants ?? [])).includes(field), `${field}: ${text.slice(0, 200)}`);
    }
  });

  it('is exact for the seller and the platform', async () => {
    assert.ok((await seen(`/products/${product.id}`, world.a.owner)).includes(4321));
    assert.ok((await seen(`/products/${product.id}`, world.admin)).includes(4321));
    const [row] = await rows<{ stock: number }>('SELECT stock FROM product_variants WHERE id = :id', { id: product.variantId });
    assert.equal(row!.stock, 4321, 'the real figure is untouched');
  });
});
