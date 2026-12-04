import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';
import { refreshPricesOnStart } from '@jobs/priceRefresh';
import { mediaStorage } from '@modules/products/productMediaRules';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

describe('catalog details', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    mock.restoreAll();
    await world.close();
  });

  const option = (productId: string, body: Record<string, unknown>) =>
    world.call('POST', `/products/${productId}/variants`, world.a.owner, { sku: `OD-${unique()}`, price: 100, stock: 1, ...body });

  it('keeps stock levels and the seller\'s standing out of public product data', async () => {
    const product = await world.liveProduct(world.a);
    const page = (await world.call('GET', `/products/slug/${product.slug}`)).data;
    const list = (await world.call('GET', `/products?vendorId=${world.a.id}&view=shop`)).data as Json[];
    for (const shown of [page, list[0]]) {
      for (const field of ['kycVerified', 'performanceScore', 'returnShippingFee']) assert.ok(!(field in shown.vendor), `vendor.${field}`);
      for (const variant of shown.variants) {
        for (const field of ['lowStockAt', 'vendorId', 'createdBy']) assert.ok(!(field in variant), `variant.${field}`);
      }
    }
    // What the page states on purpose stays.
    assert.ok('returnShippingFee' in page);
    const own = (await world.call('GET', `/products/${product.id}`, world.a.owner)).data;
    assert.ok('lowStockAt' in own.variants[0]);
  });

  it('counts only options that can be sold in a shopper\'s stock and price range', async () => {
    const product = await world.liveProduct(world.a, { price: 100, stock: 3 });
    world.expectStatus(await option(product.id, { price: 400, stock: 7 }), 201, 'dear');
    await world.approve(product.id);
    // An MRP the dearer option is now over (as after a tax rate rise): ₹472 against ₹300.
    await rows('UPDATE products SET "compareAtPrice" = 300 WHERE id = :id RETURNING id', { id: product.id });
    await rows('UPDATE product_variants SET "aboveMrp" = true WHERE "productId" = :id AND price = 400 RETURNING id', { id: product.id });
    const page = (await world.call('GET', `/products/slug/${product.slug}`)).data;
    assert.deepEqual([page.stock, Number(page.priceRangeMax), page.hasPriceRange], [3, 100, false]);
    const found = (await world.call('GET', `/search?q=${encodeURIComponent(product.name)}`)).data as Json[];
    assert.deepEqual([found[0].stock, Number(found[0].priceRangeMax)], [3, 100]);
  });

  it('lists options in the order they were added', async () => {
    const product = await world.draftProduct(world.a);
    const skus = ['B', 'A', 'C'].map((letter) => `${letter}-${unique()}`);
    for (const sku of skus) world.expectStatus(await option(product.id, { sku }), 201, sku);
    // Saving a row moves it in the table: the first one added must stay first.
    await rows(`UPDATE product_variants SET stock = 2 WHERE sku = :sku RETURNING id`, { sku: skus[0] });
    const shown = (await world.call('GET', `/products/${product.id}`, world.a.owner)).data.variants.slice(1).map((v: Json) => v.sku);
    assert.deepEqual(shown, skus);
  });

  it('sorts and filters search results', async () => {
    const word = `kettle${unique()}`;
    const cheap = await world.liveProduct(world.a, { name: `${word} basic`, price: 100 });
    const dear = await world.liveProduct(world.a, { name: `${word} deluxe`, price: 900 });
    await rows('UPDATE products SET "avgRating" = 4.5 WHERE id = :id RETURNING id', { id: dear.id });
    const ids = async (query: string) => {
      const reply = await world.call('GET', `/search?q=${word}&${query}`);
      assert.equal(reply.status, 200, reply.text);
      return (reply.data as Json[]).map((row) => row.id);
    };
    assert.deepEqual(await ids('sort=price_asc'), [cheap.id, dear.id]);
    assert.deepEqual(await ids('sort=price_desc'), [dear.id, cheap.id]);
    assert.deepEqual(await ids('sort=rating'), [dear.id, cheap.id]);
    assert.deepEqual(await ids('sort=newest'), [dear.id, cheap.id]);
    assert.deepEqual(await ids('rating=4'), [dear.id]);
  });

  it('applies a category\'s filters to search', async () => {
    const category = await world.category();
    world.expectStatus(await world.call('POST', `/categories/${category.id}/attributes`, world.admin, { name: 'Colour', type: 'ENUM', options: ['Red', 'Blue'] }), 201, 'filter');
    const word = `mug${unique()}`;
    const red = await world.liveProduct(world.a, { name: `${word} one`, categoryId: category.id });
    const blue = await world.liveProduct(world.a, { name: `${word} two`, categoryId: category.id });
    for (const [item, colour] of [[red, 'Red'], [blue, 'Blue']] as const) {
      await rows('UPDATE product_variants SET attributes = :a::jsonb WHERE id = :id RETURNING id', { a: JSON.stringify({ Colour: colour }), id: item.variantId });
    }
    const found = (await world.call('GET', `/search?q=${word}&categoryId=${category.id}&colour=Red`)).data as Json[];
    assert.deepEqual(found.map((row) => row.id), [red.id]);
  });

  it('treats % and _ in a product search as ordinary characters, and tags without regard to case', async () => {
    const draft = await world.draftProduct(world.a, { product: { tags: ['Monsoon'] } });
    const count = async (term: string) =>
      ((await world.call('GET', `/products?vendorId=${world.a.id}&limit=100&search=${encodeURIComponent(term)}`, world.a.owner)).data as Json[]);
    assert.equal((await count('%')).length, 0);
    assert.equal((await count('_')).length, 0);
    assert.ok((await count('monsoon')).some((row) => row.id === draft.id));
  });

  it('clears the whole price band together, and never half of one', async () => {
    const categoryId = (await world.category()).id;
    const rule = world.expectStatus(await world.call('POST', '/tax/rules', world.admin, { reason: 'Set for this test', categoryId, gstPercentage: 5, priceBandThreshold: 1000, gstPercentageAbove: 18 }), 201, 'rule').data;
    const patch = (body: Record<string, unknown>) => world.call('PATCH', `/tax/rules/${rule.id}`, world.admin, { reason: 'Changed for this test', ...body });
    const cleared = world.expectStatus(await patch({ priceBandThreshold: null }), 200, 'clear').data;
    assert.deepEqual([cleared.priceBandThreshold, cleared.gstPercentageAbove], [null, null]);
    assert.equal((await patch({ priceBandThreshold: 500 })).status, 422);
    assert.equal((await patch({ gstPercentageAbove: 12 })).status, 422);
    await rows('DELETE FROM tax_rules WHERE "categoryId" = :categoryId RETURNING id', { categoryId });
  });

  it('brings displayed prices up to date when the server starts', async () => {
    const product = await world.liveProduct(world.a, { price: 100 });
    await rows('UPDATE products SET "displayPrice" = 1 WHERE id = :id RETURNING id', { id: product.id });
    await refreshPricesOnStart();
    const [row] = await rows<{ displayPrice: string }>('SELECT "displayPrice" FROM products WHERE id = :id', { id: product.id });
    assert.equal(Number(row!.displayPrice), 118);
  });

  it('records what a category change changed', async () => {
    const category = await world.category({ returnWindowDays: 7 });
    world.expectStatus(await world.call('PATCH', `/categories/${category.id}`, world.admin, { returnWindowDays: 15, name: category.name }), 200, 'edit');
    const [audit] = await rows<{ metadata: Json }>(`SELECT metadata FROM audit_logs WHERE "entityId" = :id AND action = 'CATEGORY_UPDATED'`, { id: category.id });
    assert.deepEqual(audit!.metadata.before, { returnWindowDays: 7 });
    assert.deepEqual(audit!.metadata.after, { returnWindowDays: 15 });
  });

  it('reorders categories only with the whole set of siblings', async () => {
    const parent = await world.category();
    const [one, two] = [await world.category({ parentId: parent.id }), await world.category({ parentId: parent.id })];
    const order = (orderedIds: string[]) => world.call('PATCH', '/categories/reorder', world.admin, { orderedIds });
    assert.equal((await order([two.id])).status, 422);
    assert.equal((await order([two.id, two.id])).status, 422);
    world.expectStatus(await order([two.id, one.id]), 200, 'order');
  });

  it('shows shoppers their own waiting stock alerts', async () => {
    const product = await world.liveProduct(world.a, { stock: 0 });
    world.expectStatus(await world.call('POST', '/inventory/stock-alerts', world.customer, { variantId: product.variantId }), 201, 'ask');
    const mine = world.expectStatus(await world.call('GET', '/inventory/stock-alerts', world.customer), 200, 'list').data as Json[];
    const alert = mine.find((row) => row.variantId === product.variantId);
    assert.equal(alert.product.name, product.name);
    assert.equal(alert.product.slug, product.slug);
    assert.deepEqual((await world.call('GET', '/inventory/stock-alerts', world.admin)).data, []);
    assert.equal((await world.call('GET', '/inventory/stock-alerts')).status, 401);
    world.expectStatus(await world.call('DELETE', `/inventory/stock-alerts/${alert.id}`, world.customer), 200, 'remove');
  });

  it('keeps the file of a picture that sold orders still show in their emails', async () => {
    const removed: string[] = [];
    mock.method(mediaStorage, 'remove', async (url: string) => void removed.push(url));
    const sold = await world.liveProduct(world.a);
    const unsold = await world.liveProduct(world.a);
    for (const product of [sold, unsold]) {
      world.expectStatus(await world.call('POST', `/products/${product.id}/images`, world.a.owner, { url: `https://example.invalid/${product.id}.jpg` }), 201, 'image');
    }
    await rows('DELETE FROM cart_items WHERE "cartId" IN (SELECT id FROM carts WHERE "userId" = :id) RETURNING id', { id: world.customer.id });
    await world.call('POST', '/cart/items', world.customer, { variantId: sold.variantId, quantity: 1 });
    world.expectStatus(await world.call('POST', '/checkout', world.customer, { shippingAddressId: world.addressId, billingAddressId: world.addressId, paymentMethod: 'COD' }, { 'idempotency-key': world.requestId() }), 201, 'order');
    for (const product of [sold, unsold]) world.expectStatus(await world.call('DELETE', `/products/images/${product.imageId}`, world.a.owner), 204, 'delete');
    assert.deepEqual(removed, [], 'physical cleanup is deferred to the reference-aware worker');
  });
});
