import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

describe('shop pages, names and addresses', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  const create = async (who: typeof world.a, name: string) =>
    world.call('POST', '/products', who.owner, { categoryId: (await world.category()).id, name, description: 'x', basePrice: 10 });

  it('lists only what is on sale on a shop page, even for the seller or an admin', async () => {
    const vendor = await world.createVendor();
    const live = await world.liveProduct(vendor);
    await world.draftProduct(vendor);
    for (const who of [world.admin, vendor.owner]) {
      const shop = await world.call('GET', `/products?vendorId=${vendor.id}&view=shop`, who);
      assert.deepEqual((shop.data as Json[]).map((row) => row.id), [live.id], shop.text.slice(0, 200));
      assert.ok(!('rejectionNote' in shop.data[0]));
      const managed = await world.call('GET', `/products?vendorId=${vendor.id}`, who);
      assert.equal(managed.data.length, 2);
    }
  });

  it('lets two sellers use the same product name and SKU, without telling one about the other', async () => {
    const name = `Shared Name ${unique()}`;
    const first = world.expectStatus(await create(world.a, name), 201, 'first').data;
    const second = world.expectStatus(await create(world.b, name), 201, 'second').data;
    assert.notEqual(first.slug, second.slug);
    assert.equal((await create(world.a, name.toUpperCase())).status, 422, 'the same seller twice');
    const sku = `SAME-${unique()}`;
    const variant = (id: string, who: typeof world.a) => world.call('POST', `/products/${id}/variants`, who.owner, { sku, price: 10, stock: 1 });
    world.expectStatus(await variant(first.id, world.a), 201, 'variant a');
    world.expectStatus(await variant(second.id, world.b), 201, 'variant b');
    const again = world.expectStatus(await create(world.a, `${name} two`), 201, 'third').data;
    assert.equal((await variant(again.id, world.a)).status, 422, 'the same seller twice');
  });

  it('keeps a published product at its address when it is renamed', async () => {
    const product = await world.liveProduct(world.a);
    const renamed = world.expectStatus(await world.call('PATCH', `/products/${product.id}`, world.a.owner, { name: `Renamed ${unique()}` }), 200, 'rename').data;
    assert.equal(renamed.slug, product.slug);
    assert.equal((await world.call('GET', `/products/slug/${product.slug}`)).status, 200);
    const draft = await world.draftProduct(world.a);
    const next = `Never Published ${unique()}`;
    const edited = await world.call('PATCH', `/products/${draft.id}`, world.a.owner, { name: next });
    assert.equal(edited.data.slug, next.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
  });

  it('allows the same category name under different parents', async () => {
    const [men, women] = [await world.category(), await world.category()];
    const name = `Accessories ${unique()}`;
    const add = (parentId: string) => world.call('POST', '/categories', world.admin, { name, parentId });
    const first = world.expectStatus(await add(men.id), 201, 'men').data;
    const second = world.expectStatus(await add(women.id), 201, 'women').data;
    assert.notEqual(first.slug, second.slug);
    assert.equal((await add(men.id)).status, 422);
    assert.equal((await world.call('GET', `/categories/resolve?path=${women.slug}/${second.slug}`)).data.id, second.id);
    await rows('DELETE FROM categories WHERE id IN (:ids) RETURNING id', { ids: [first.id, second.id] });
  });

  it('will not delete a category that coupons, offers or banners still point at, and clears the rest', async () => {
    const category = await world.category();
    const tag = unique().toUpperCase();
    const soon = new Date(Date.now() - 1000).toISOString();
    const later = new Date(Date.now() + 86_400_000).toISOString();
    world.expectStatus(await world.call('POST', '/coupons', world.admin,
      { code: `DEL${tag}`, type: 'PERCENTAGE', value: 5, status: 'DRAFT', startDate: soon, endDate: later, applicableScope: { type: 'category', ids: [category.id] } }), 201, 'coupon');
    world.expectStatus(await world.call('POST', '/cashback-offers', world.admin,
      { name: `Offer ${tag}`, percent: 5, startsAt: soon, endsAt: later, categoryIds: [category.id], isActive: true }), 201, 'offer');
    world.expectStatus(await world.call('POST', '/homepage/admin/banners', world.admin,
      { title: `Del ${tag}`, imageUrl: 'https://example.invalid/b.jpg', linkType: 'CATEGORY', linkTargetId: category.id }), 201, 'banner');
    await rows('INSERT INTO vendor_categories (id, "vendorId", "categoryId", "createdAt", "updatedAt") VALUES (gen_random_uuid(), :vendor, :id, NOW(), NOW()) RETURNING id', { vendor: world.a.id, id: category.id });

    const remove = () => world.call('DELETE', `/categories/${category.id}`, world.admin);
    const refused = await remove();
    assert.equal(refused.status, 422, refused.text);
    for (const part of [`DEL${tag}`, `Offer ${tag}`, `Del ${tag}`]) assert.ok(refused.error.message.includes(part), refused.error.message);

    await rows(`UPDATE coupons SET status = 'ARCHIVED' WHERE code = :code RETURNING id`, { code: `DEL${tag}` });
    await rows(`UPDATE cashback_offers SET "deletedAt" = NOW() WHERE name = :name RETURNING id`, { name: `Offer ${tag}` });
    await rows(`DELETE FROM promo_banners WHERE title = :title RETURNING id`, { title: `Del ${tag}` });
    world.expectStatus(await remove(), 204, 'delete');
    const links = await rows('SELECT id FROM vendor_categories WHERE "categoryId" = :id AND "deletedAt" IS NULL', { id: category.id });
    assert.equal(links.length, 0);
  });
});
