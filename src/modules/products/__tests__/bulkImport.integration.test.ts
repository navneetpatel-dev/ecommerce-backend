import assert from 'node:assert/strict';
import { importImages } from './importImageFixture';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

describe('bulk import', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  async function upload(csv: string): Promise<Json[]> {
    const form = new FormData();
    form.append('file', new Blob([csv], { type: 'text/csv' }), 'products.csv');
    const res = await fetch(`${world.base}/products/bulk-import`, { method: 'POST', headers: { authorization: `Bearer ${world.a.owner.token}` }, body: form });
    const body = await res.json() as Json;
    assert.equal(res.status, 200, JSON.stringify(body));
    return body.data;
  }

  it('brings in tags, specifications, an option with stock, categories by address and pictures', async () => {
    const department = await world.category();
    const shelf = await world.category({ parentId: department.id });
    const extra = await world.category();
    const name = `Imported ${unique()}`;
    const sku = `IMP-${unique()}`;
    const urls = (await importImages(world.a.owner.id)).map((image) => image.url);
    const [result] = await upload([
      'category,name,description,basePrice,tags,specs,secondaryCategories,sku,stock,variantOptions,weightGrams,imageUrls',
      `${department.slug}/${shelf.slug},${name},A thing,250,new|gift,"Material: Steel; Capacity: 2 L",${extra.slug},${sku},12,"Colour: Red; Size: M",750,${urls.join('|')}`,
    ].join('\n'));
    assert.equal(result.success, true, result.error);
    const product = (await world.call('GET', `/products/${result.productId}`, world.a.owner)).data;
    assert.equal(product.categoryId, shelf.id);
    assert.deepEqual(product.tags, ['new', 'gift']);
    assert.deepEqual(product.specs, { Material: 'Steel', Capacity: '2 L' });
    assert.deepEqual(product.secondaryCategories.map((row: Json) => row.id), [extra.id]);
    assert.deepEqual(product.variants.map((v: Json) => [v.sku, v.stock, v.attributes, v.weightGrams, Number(v.price)]),
      [[sku, 12, { Colour: 'Red', Size: 'M' }, 750, 250]]);
    assert.deepEqual(product.images.map((image: Json) => [image.url, image.isPrimary]).sort(),
      [[urls[0], true], [urls[1], false]].sort());
    assert.equal(product.status, 'DRAFT');
  });

  it('leaves nothing behind for a row it cannot finish, and says why', async () => {
    const category = await world.category();
    const name = `Half ${unique()}`;
    const results = await upload([
      'category,name,description,basePrice,sku,stock',
      `no-such-category,${name} a,x,10,A-${unique()},1`,
      `${category.slug},${name} b,x,10,bad sku!,1`,
    ].join('\n'));
    assert.deepEqual(results.map((row) => row.success), [false, false]);
    assert.match(results[0]!.error, /category/i);
    assert.match(results[1]!.error, /SKU/);
    const left = await rows('SELECT id FROM products WHERE name LIKE :name AND "deletedAt" IS NULL', { name: `${name}%` });
    assert.equal(left.length, 0);
  });

  it('refuses a column it does not know instead of dropping it', async () => {
    const category = await world.category();
    const form = new FormData();
    form.append('file', new Blob([`categoryId,name,description,basePrice,colour\n${category.id},X ${unique()},x,10,red`], { type: 'text/csv' }), 'p.csv');
    const res = await fetch(`${world.base}/products/bulk-import`, { method: 'POST', headers: { authorization: `Bearer ${world.a.owner.token}` }, body: form });
    assert.equal(res.status, 422);
    assert.match(await res.text(), /colour/);
  });
});
