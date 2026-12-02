import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  SKIP_ON_DEV_DB,
  rows,
  startCatalogWorld,
  unique,
  type CatalogWorld,
  type Json,
  type TestCategory,
} from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

describe('category filters', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  const addFilter = (category: TestCategory, name: string, options: string[], type = 'ENUM') =>
    world.call('POST', `/categories/${category.id}/attributes`, world.admin, { name, type, options });
  async function filterOn(category: TestCategory, name: string, options: string[]) {
    return world.expectStatus(await addFilter(category, name, options), 201, `filter ${name}`).data as { id: string };
  }
  /** A live product with one option, e.g. { Colour: 'Red' }. */
  async function item(category: TestCategory, attributes: Record<string, string>, price = 100) {
    const draft = await world.draftProduct(world.a, { categoryId: category.id, price });
    await rows('UPDATE product_variants SET attributes = :attributes::jsonb WHERE id = :id RETURNING id', {
      attributes: JSON.stringify(attributes),
      id: draft.variantId,
    });
    world.expectStatus(await world.call('POST', `/products/${draft.id}/submit`, world.a.owner), 200, 'submit');
    const [state] = await rows<{ status: string }>('SELECT status FROM products WHERE id = :id', { id: draft.id });
    if (state!.status !== 'LIVE') await world.approve(draft.id);
    return draft;
  }
  const listed = async (category: TestCategory, query: string) => {
    const reply = await world.call('GET', `/products?categoryId=${category.id}&includeDescendants=true&limit=50&${query}`);
    assert.equal(reply.status, 200, reply.text);
    return (reply.data as Json[]).map((row) => row.id).sort();
  };
  const facets = async (category: TestCategory, query = '') => {
    const reply = await world.call('GET', `/categories/${category.id}/facets?${query}`);
    assert.equal(reply.status, 200, reply.text);
    return Object.fromEntries(
      (reply.data.facets as Json[]).map((facet) => [
        facet.filterKey,
        Object.fromEntries(facet.options.map((option: Json) => [option.value, option.count])),
      ]),
    );
  };

  it('keeps matching after a rename, because the options are renamed with it', async () => {
    const category = await world.category();
    const child = await world.category({ parentId: category.id });
    const filter = await filterOn(category, 'Colour', ['Red', 'Blue']);
    const red = await item(category, { Colour: 'Red' });
    const below = await item(child, { colour: 'Red' });
    world.expectStatus(
      await world.call('PATCH', `/categories/${category.id}/attributes/${filter.id}`, world.admin, { name: 'Shade' }),
      200,
      'rename',
    );
    assert.deepEqual(await listed(category, 'shade=Red'), [red.id, below.id].sort());
    assert.deepEqual((await facets(category)).shade, { Red: 2, Blue: 0 });
    const keys = await rows<{ attributes: Json }>('SELECT attributes FROM product_variants WHERE id IN (:ids)', {
      ids: [red.variantId, below.variantId],
    });
    assert.deepEqual(
      keys.map((row) => row.attributes),
      [{ Shade: 'Red' }, { Shade: 'Red' }],
    );
  });

  it('audits filter changes, and reorders only the whole list', async () => {
    const category = await world.category();
    const one = await filterOn(category, 'Colour', ['Red']);
    const two = await filterOn(category, 'Size', ['S']);
    const order = (orderedIds: string[]) =>
      world.call('PATCH', `/categories/${category.id}/attributes/reorder`, world.admin, { orderedIds });
    assert.equal((await order([two.id])).status, 422);
    assert.equal((await order([two.id, two.id])).status, 422);
    world.expectStatus(await order([two.id, one.id]), 200, 'order');
    world.expectStatus(
      await world.call('PATCH', `/categories/${category.id}/attributes/${two.id}`, world.admin, { options: ['S', 'M'] }),
      200,
      'edit',
    );
    world.expectStatus(await world.call('DELETE', `/categories/${category.id}/attributes/${one.id}`, world.admin), 204, 'delete');
    const actions = await rows<{ action: string }>('SELECT action FROM audit_logs WHERE "entityId" = :id ORDER BY "createdAt"', {
      id: category.id,
    });
    assert.deepEqual(
      actions.map((row) => row.action),
      [
        'CATEGORY_ATTRIBUTE_CREATED',
        'CATEGORY_ATTRIBUTE_CREATED',
        'CATEGORY_ATTRIBUTES_REORDERED',
        'CATEGORY_ATTRIBUTE_UPDATED',
        'CATEGORY_ATTRIBUTE_DELETED',
      ],
    );
  });

  it('refuses names the web address already uses, and the same name twice', async () => {
    const category = await world.category();
    for (const name of ['Rating', 'sort', 'Page', 'Min Price', 'In-Stock', 'q', '!!!']) {
      assert.equal((await addFilter(category, name, ['a'])).status, 422, name);
    }
    const colour = await filterOn(category, 'Colour', ['Red']);
    assert.equal((await addFilter(category, 'colour', ['Red'])).status, 422);
    assert.equal((await addFilter(category, ' COLOUR ', ['Red'])).status, 422);
    const size = await filterOn(category, 'Size', ['S']);
    for (const name of ['COLOUR', 'rating']) {
      assert.equal(
        (await world.call('PATCH', `/categories/${category.id}/attributes/${size.id}`, world.admin, { name })).status,
        422,
        name,
      );
    }
    world.expectStatus(
      await world.call('PATCH', `/categories/${category.id}/attributes/${colour.id}`, world.admin, { name: 'COLOUR' }),
      200,
      'recase',
    );
  });

  it("accepts only a filter's options from a vendor, spelt as the filter spells them", async () => {
    const parent = await world.category();
    const child = await world.category({ parentId: parent.id });
    await filterOn(parent, 'Colour', ['Red', 'Blue']);
    const product = await world.draftProduct(world.a, { categoryId: child.id });
    const add = (attributes: Record<string, string>) =>
      world.call('POST', `/products/${product.id}/variants`, world.a.owner, { sku: `OPT-${unique()}`, price: 100, stock: 1, attributes });
    const refused = await add({ Colour: 'Reddish' });
    assert.equal(refused.status, 422, refused.text);
    assert.match(JSON.stringify(refused.error.details), /Red, Blue/);
    const added = world.expectStatus(await add({ colour: 'red', Pack: 'anything goes' }), 201, 'variant');
    assert.deepEqual(added.data.attributes, { Colour: 'Red', Pack: 'anything goes' });
    assert.equal(
      (await world.call('PATCH', `/products/variants/${added.data.id}`, world.a.owner, { attributes: { Colour: 'Green' } })).status,
      422,
    );
    // A value saved before the filter offered fixed options stays editable as it is.
    await rows(`UPDATE product_variants SET attributes = '{"Colour":"Teal"}' WHERE id = :id RETURNING id`, { id: added.data.id });
    world.expectStatus(
      await world.call('PATCH', `/products/variants/${added.data.id}`, world.a.owner, { attributes: { Colour: 'Teal' }, weightGrams: 200 }),
      200,
      'keep',
    );
  });

  it('counts options within the price range, rating, search and stock chosen', async () => {
    const category = await world.category();
    await filterOn(category, 'Colour', ['Red']);
    const cheap = await item(category, { Colour: 'Red' }, 100);
    await item(category, { Colour: 'Red' }, 900);
    assert.equal((await facets(category)).colour!.Red, 2);
    assert.equal((await facets(category, 'maxPrice=500')).colour!.Red, 1);
    assert.equal((await facets(category, 'minPrice=500')).colour!.Red, 1);
    assert.equal((await facets(category, 'rating=4')).colour!.Red, 0);
    assert.equal((await facets(category, `search=${encodeURIComponent(cheap.name)}`)).colour!.Red, 1);
    await rows('UPDATE product_variants SET stock = 0 WHERE id = :id RETURNING id', { id: cheap.variantId });
    assert.equal((await facets(category, 'inStock=true')).colour!.Red, 1);
  });

  it("shows a subcategory its parent's filters, and a parent its subcategories'", async () => {
    const parent = await world.category();
    const child = await world.category({ parentId: parent.id });
    await filterOn(parent, 'Colour', ['Red']);
    await filterOn(child, 'Size', ['S', 'M']);
    await filterOn(child, 'colour', ['Blue']);
    const blue = await item(child, { Colour: 'Blue', Size: 'M' });
    const red = await item(parent, { Colour: 'Red' });
    assert.deepEqual(await facets(child), { colour: { Blue: 1, Red: 0 }, size: { S: 0, M: 1 } });
    assert.deepEqual(await facets(parent), { colour: { Red: 1, Blue: 1 }, size: { S: 0, M: 1 } });
    assert.deepEqual(await listed(parent, 'size=M'), [blue.id]);
    assert.deepEqual(await listed(parent, 'colour=Red&colour=Blue'), [blue.id, red.id].sort());
    assert.deepEqual(await listed(child, 'colour=Red'), []);
  });

  it('offers a vendor the option choices of the category and those above it, spelt the nearest way', async () => {
    const parent = await world.category();
    const child = await world.category({ parentId: parent.id });
    const grandchild = await world.category({ parentId: child.id });
    await filterOn(parent, 'Colour', ['Red']);
    await filterOn(child, 'colour', ['Blue']);
    world.expectStatus(await addFilter(child, 'Length', [], 'RANGE'), 201, 'range');
    await filterOn(grandchild, 'Size', ['S']);
    const offered = async (category: TestCategory) => {
      const reply = await world.call('GET', `/categories/${category.id}/variant-options`, world.a.owner);
      assert.equal(reply.status, 200, reply.text);
      // The order is the admin's (display order, then name as the database sorts it).
      return (reply.data as Json[]).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    };
    assert.deepEqual(await offered(child), [
      { name: 'colour', choices: ['Blue', 'Red'] },
      { name: 'Length', choices: [] },
    ]);
    assert.deepEqual(await offered(await world.category()), []);
    assert.equal((await world.call('GET', `/categories/${child.id}/variant-options`, world.customer)).status, 403);
  });
});
