import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

/** A category page lives at its full path, so every link to a subcategory has to carry it. */
describe('links to a subcategory', { skip: SKIP_ON_DEV_DB }, () => {
  const bannerTitle = `Banner ${unique()}`;
  let parent: { id: string; slug: string };
  let child: { id: string; slug: string };
  let product: { slug: string };

  before(async () => {
    world = await startCatalogWorld();
    parent = await world.category();
    child = await world.category({ parentId: parent.id });
    product = await world.liveProduct(world.a, { product: { secondaryCategoryIds: [child.id] } });
    world.expectStatus(
      await world.call('POST', '/homepage/admin/banners', world.admin,
        { title: bannerTitle, imageUrl: 'https://example.invalid/b.jpg', linkType: 'CATEGORY', linkTargetId: child.id, status: 'ACTIVE' }),
      201, 'banner',
    );
  });
  after(async () => {
    await rows('DELETE FROM promo_banners WHERE title = :title RETURNING id', { title: bannerTitle });
    await world.close();
  });

  const resolves = async (path: string) => {
    const reply = await world.call('GET', `/categories/resolve?path=${encodeURIComponent(path)}`);
    assert.equal(reply.status, 200, `${path}: ${reply.text}`);
  };

  it('gives a banner the path its category page is at', async () => {
    const reply = await world.call('GET', '/homepage/banners');
    const banner = reply.data.find((row: Json) => row.title === bannerTitle);
    assert.equal(banner.linkPath, `${parent.slug}/${child.slug}`);
    await resolves(banner.linkPath);
  });

  it('gives each secondary category on a product page its path', async () => {
    const reply = await world.call('GET', `/products/slug/${product.slug}`);
    const [secondary] = reply.data.secondaryCategories;
    assert.equal(secondary.path, `${parent.slug}/${child.slug}`);
    await resolves(secondary.path);
  });

  it('offers no link to a category that cannot be browsed', async () => {
    await rows("UPDATE categories SET status = 'ARCHIVED' WHERE id = :id RETURNING id", { id: parent.id });
    const banners = await world.call('GET', '/homepage/banners');
    assert.ok(!banners.data.some((row: Json) => row.title === bannerTitle), 'banner hidden');
    const page = await world.call('GET', `/products/slug/${product.slug}`);
    assert.equal(page.data.secondaryCategories[0].path, null);
  });
});
