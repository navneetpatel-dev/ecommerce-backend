import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

/** What a reviewer is shown of a listing sent back: every pricing change since it was last approved. */
let world: CatalogWorld;

const changes = async (productId: string) => {
  const reply = world.expectStatus(await world.call('GET', `/products/${productId}/review-changes`, world.admin), 200, 'changes');
  return reply.data as Json[];
};
const find = (list: Json[], field: string) => list.find((change) => change.field === field);
const edit = async (productId: string, body: unknown) =>
  world.expectStatus(await world.call('PATCH', `/products/${productId}`, world.a.owner, body), 200, 'edit');
const editVariant = async (variantId: string, body: unknown) =>
  world.expectStatus(await world.call('PATCH', `/products/variants/${variantId}`, world.a.owner, body), 200, 'edit variant');

describe('review changes', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  it('lists what changed since approval, with the approved and the current values', async () => {
    const product = await world.liveProduct(world.a, { price: 100, product: { compareAtPrice: 500 } });
    const other = await world.category();
    const sku = `FX-NEW-${unique()}`;
    await editVariant(product.variantId, { price: 120 });
    // Changed again while waiting: the reviewer sees the approved figure and the latest one.
    await editVariant(product.variantId, { price: 130 });
    await edit(product.id, { categoryId: other.id });
    await edit(product.id, { hsnCode: '7323' });
    world.expectStatus(await world.call('POST', `/products/${product.id}/variants`, world.a.owner, { sku, price: 150, stock: 2 }), 201, 'new option');

    const list = await changes(product.id);
    assert.deepEqual(
      [find(list, 'VARIANT_PRICE')?.before, find(list, 'VARIANT_PRICE')?.after],
      [100, 130],
    );
    const category = find(list, 'CATEGORY')!;
    assert.equal(category.after, other.name);
    assert.equal(category.before.startsWith('Fixture Category'), true);
    assert.equal(typeof category.beforeGstPercent, 'number');
    assert.equal(typeof category.afterGstPercent, 'number');
    assert.deepEqual([find(list, 'HSN')?.before, find(list, 'HSN')?.after], [null, '7323']);
    assert.deepEqual([find(list, 'NEW_OPTION')?.sku, find(list, 'NEW_OPTION')?.after], [sku, 150]);
  });

  it('leaves out a figure put back to what was approved, and starts afresh after an approval', async () => {
    const product = await world.liveProduct(world.a, { price: 100, product: { compareAtPrice: 500 } });
    await edit(product.id, { compareAtPrice: 600 });
    await edit(product.id, { compareAtPrice: 500 });
    assert.equal(find(await changes(product.id), 'MRP'), undefined);
    await world.approve(product.id);
    assert.deepEqual(await changes(product.id), []);
    await edit(product.id, { compareAtPrice: 700 });
    assert.deepEqual((await changes(product.id)).map((change) => [change.field, change.before, change.after]), [['MRP', 500, 700]]);
  });

  it('keeps counting what a vendor changes after a rejection', async () => {
    const product = await world.liveProduct(world.a, { price: 100 });
    await editVariant(product.variantId, { price: 140 });
    world.expectStatus(await world.call('POST', `/products/${product.id}/reject`, world.admin, { rejectionNote: 'Price looks wrong for this item' }), 200, 'reject');
    await edit(product.id, { codEnabled: false });
    world.expectStatus(await world.call('POST', `/products/${product.id}/submit`, world.a.owner), 200, 'resubmit');
    const list = await changes(product.id);
    assert.ok(find(list, 'VARIANT_PRICE'), 'the rejected change');
    assert.deepEqual([find(list, 'COD')?.after], [false]);
  });

  it('says nothing for a listing never approved, and is for reviewers only', async () => {
    const draft = await world.draftProduct(world.a);
    await edit(draft.id, { compareAtPrice: 900 });
    assert.deepEqual(await changes(draft.id), []);
    for (const who of [world.a.owner, world.customer]) {
      assert.equal((await world.call('GET', `/products/${draft.id}/review-changes`, who)).status, 403);
    }
  });
});
