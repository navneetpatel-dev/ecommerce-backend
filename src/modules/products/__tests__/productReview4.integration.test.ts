import assert from 'node:assert/strict';
import { before, after, describe, it } from 'node:test';
import { startCatalogWorld, SKIP_ON_DEV_DB, rows, unique } from '../../../testHelpers/catalogFixtures';
import { PERMISSION_KEYS } from '@core/permissions/permissionKeys';
import { resolvePermissionsForUser } from '@middleware/rbac.middleware';
describe('Product review: vendor, platform and customer flows', { skip: SKIP_ON_DEV_DB }, () => {
  let w: Awaited<ReturnType<typeof startCatalogWorld>>;
  before(async () => {
    w = await startCatalogWorld();
  });
  after(async () => {
    await w?.close();
  });
  it('moves a wishlist product atomically using the selected variant and preserves failures', async () => {
    const product = await w.draftProduct(w.a, { stock: 3 });
    const second = await w.call('POST', `/products/${product.id}/variants`, w.a.owner, {
      sku: `SECOND-${unique()}`,
      price: 200,
      stock: 2,
      attributes: { Colour: 'Blue' },
    });
    assert.equal(second.status, 201);
    await w.call('POST', `/products/${product.id}/submit`, w.a.owner);
    await w.approve(product.id);
    assert.equal((await w.call('POST', '/wishlist/items', w.customer, { productId: product.id })).status, 201);
    assert.equal((await w.call('POST', `/wishlist/items/${product.id}/move-to-cart`, w.customer, {})).status, 422);
    const move = await w.call('POST', `/wishlist/items/${product.id}/move-to-cart`, w.customer, { variantId: second.data.id });
    assert.equal(move.status, 200, move.text);
    const cart = await w.call('GET', '/cart', w.customer);
    assert.ok(cart.data.items.some((item: { variantId: string }) => item.variantId === second.data.id));
    const wishlist = await w.call('GET', '/wishlist', w.customer);
    assert.ok(!wishlist.data.items.some((item: { productId: string }) => item.productId === product.id));
    await w.call('POST', '/wishlist/items', w.customer, { productId: product.id });
    const failing = await w.call('POST', `/wishlist/items/${product.id}/move-to-cart`, w.customer, {
      variantId: '00000000-0000-4000-8000-000000000001',
    });
    assert.equal(failing.status, 422);
    assert.ok(
      (await w.call('GET', '/wishlist', w.customer)).data.items.some((item: { productId: string }) => item.productId === product.id),
    );
  });
  it('searches variant SKUs within store scope, including literal wildcards', async () => {
    const product = await w.draftProduct(w.a);
    const sku = `LOOKUP-${unique()}`;
    await rows('UPDATE product_variants SET sku=:sku WHERE id=:id', { sku, id: product.variantId });
    const vendor = await w.call('GET', `/products?search=${sku}&vendorId=${w.a.id}`, w.a.owner);
    assert.equal(vendor.status, 200, vendor.text);
    assert.ok(vendor.data.some((p: { id: string }) => p.id === product.id));
    const admin = await w.call('GET', `/products?search=${sku}&vendorId=${w.a.id}`, w.admin);
    assert.ok(admin.data.some((p: { id: string }) => p.id === product.id));
    const other = await w.call('GET', `/products?search=${sku}`, w.b.owner);
    assert.ok(!other.data.some((p: { id: string }) => p.id === product.id));
    assert.equal((await w.call('GET', '/products?search=%25_%5C', w.a.owner)).status, 200);
  });
  it('retires images of a deleted variant and promotes remaining product media', async () => {
    const product = await w.draftProduct(w.a);
    const extra = await w.call('POST', `/products/${product.id}/variants`, w.a.owner, {
      sku: `IMAGE-${unique()}`,
      price: 100,
      stock: 2,
      attributes: { Colour: 'Red' },
    });
    const image = await w.call('POST', `/products/${product.id}/images`, w.a.owner, {
      url: 'https://example.invalid/deleted-variant.jpg',
      variantId: extra.data.id,
      isPrimary: true,
    });
    assert.equal(image.status, 201);
    assert.equal((await w.call('DELETE', `/products/variants/${extra.data.id}`, w.admin)).status, 204);
    const detail = await w.call('GET', `/products/${product.id}`, w.a.owner);
    assert.equal(detail.data.images.length, 1);
    assert.equal(detail.data.images[0].isPrimary, true);
    assert.ok(!detail.data.images.some((item: { id: string }) => item.id === image.data.id));
    const archived = await rows('SELECT "deletedAt" FROM product_images WHERE id=:id', { id: image.data.id });
    assert.ok(archived[0].deletedAt);
  });
  it('Super Admin inherits every admin capability without enumerated grants', async () => {
    assert.deepEqual(new Set(await resolvePermissionsForUser({ role: { name: 'SUPER_ADMIN' } })), new Set(PERMISSION_KEYS));
  });
});
