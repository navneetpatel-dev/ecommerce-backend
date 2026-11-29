import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

/** "Seed" is an ordinary word on a shelf: seed drills, seed trays, seed oil. */
describe('a product whose name starts with "Seed "', { skip: SKIP_ON_DEV_DB }, () => {
  const word = `planter${unique()}`;
  let product: { id: string; name: string; slug: string; variantId: string };
  before(async () => {
    world = await startCatalogWorld();
    product = await world.liveProduct(world.a, { name: `Seed Drill ${word}` });
  });
  after(async () => {
    await world.close();
  });

  it('has a product page, shows in listings and search, and can be bought', async () => {
    const page = await world.call('GET', `/products/slug/${product.slug}`);
    assert.equal(page.status, 200, page.text);
    const listed = await world.call('GET', `/products?vendorId=${world.a.id}&limit=50`);
    assert.ok(listed.data.some((row: Json) => row.id === product.id), 'in the listing');
    for (const path of [`/search?q=${word}`, `/search/autocomplete?q=${word}`]) {
      const found = await world.call('GET', path);
      assert.equal(found.status, 200, found.text);
      assert.ok(found.text.includes(product.id), `${path}: ${found.text.slice(0, 200)}`);
    }
    await rows('DELETE FROM cart_items WHERE "cartId" IN (SELECT id FROM carts WHERE "userId" = :id) RETURNING id', { id: world.customer.id });
    const added = await world.call('POST', '/cart/items', world.customer, { variantId: product.variantId, quantity: 1 });
    assert.equal(added.status, 201, added.text);
  });
});
