import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import { notificationsService } from '@modules/notifications/notifications.service';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
let restocked: string[] = [];

describe('stock alerts and saved products', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
    mock.method(notificationsService, 'enqueue', (async () => ({}) as never) as never);
    mock.method(notificationsService, 'sendBackInStock', ((userId: string, productId: string) => (restocked.push(`${userId}:${productId}`), Promise.resolve(null))) as never);
  });
  beforeEach(() => {
    restocked = [];
  });
  after(async () => {
    mock.restoreAll();
    await world.close();
  });

  const settle = () => new Promise((resolve) => setTimeout(resolve, 700));
  const ask = (variantId: string) => world.call('POST', '/inventory/stock-alerts', null, { variantId, guestEmail: `a-${unique()}@example.invalid` });
  const save = (productId: string) => world.call('POST', '/wishlist/items', world.customer, { productId });

  it('takes an alert only for a sold-out option shoppers can see', async () => {
    const draft = await world.draftProduct(world.a, { stock: 0 });
    assert.equal((await ask(draft.variantId)).status, 404);
    const stocked = await world.liveProduct(world.a, { stock: 3 });
    const refused = await ask(stocked.variantId);
    assert.equal(refused.status, 422, refused.text);
    const soldOut = await world.liveProduct(world.a, { stock: 0 });
    assert.equal((await ask(soldOut.variantId)).status, 201);
  });

  it('tells savers about a new in-stock option, once it is on sale', async () => {
    const product = await world.liveProduct(world.a, { stock: 0 });
    world.expectStatus(await save(product.id), 201, 'save');
    const add = (who: Parameters<CatalogWorld['call']>[2], body: Record<string, unknown> = {}) =>
      world.call('POST', `/products/${product.id}/variants`, who, { sku: `NEW-${unique()}`, price: 100, stock: 4, ...body });
    world.expectStatus(await add(world.a.owner), 201, 'vendor option');
    await settle();
    assert.deepEqual(restocked, [], 'not while it waits for review');
    await world.approve(product.id);
    await settle();
    assert.deepEqual(restocked, [`${world.customer.id}:${product.id}`]);
    restocked = [];
    world.expectStatus(await add(world.admin, { changeReason: 'Added for the vendor' }), 201, 'platform option');
    await settle();
    assert.deepEqual(restocked, [`${world.customer.id}:${product.id}`]);
  });

  it('tells every saver, however many', async () => {
    const product = await world.liveProduct(world.a, { stock: 0 });
    await rows(
      `WITH people AS (
         INSERT INTO users (id, email, name, "roleId", status, "emailVerified", "createdAt", "updatedAt")
         SELECT gen_random_uuid(), 'bulk-' || n || '-' || :tag || '@example.invalid', 'Saver', "roleId", 'ACTIVE', true, NOW(), NOW()
         FROM users, generate_series(1, 230) n WHERE users.id = :customer RETURNING id),
       lists AS (INSERT INTO wishlists (id, "userId", "createdAt", "updatedAt") SELECT gen_random_uuid(), id, NOW(), NOW() FROM people RETURNING id)
       INSERT INTO wishlist_items (id, "wishlistId", "productId", "priceAtAdd", "createdAt", "updatedAt")
       SELECT gen_random_uuid(), id, :product, 100, NOW(), NOW() FROM lists RETURNING id`,
      { tag: unique(), customer: world.customer.id, product: product.id },
    );
    world.expectStatus(await world.call('PATCH', `/inventory/variants/${product.variantId}/stock`, world.a.owner, { stock: 5, expectedStock: 0 }), 200, 'restock');
    await settle();
    assert.equal(restocked.length, 230);
  });

  it('keeps a deleted product on the wishlist, marked as gone, without internal details', async () => {
    const product = await world.liveProduct(world.a);
    world.expectStatus(await save(product.id), 201, 'save');
    const listed = async () =>
      (world.expectStatus(await world.call('GET', '/wishlist', world.customer), 200, 'wishlist').data.items as Json[]).find((item) => item.productId === product.id);
    for (const field of ['createdBy', 'approvedById', 'rejectionNote', 'listedByPlatform', 'vendorConsentNote', 'submittedAt', 'archiveReason']) {
      assert.ok(!(field in (await listed()).product), field);
    }
    world.expectStatus(await world.call('DELETE', `/products/${product.id}`, world.a.owner), 204, 'delete');
    const gone = await listed();
    assert.equal(gone.product?.name, product.name);
    assert.equal(gone.isAvailable, false);
    assert.equal(gone.unavailableReason, 'VARIANT_REMOVED');
    assert.equal(gone.priceDropAmount, null);
    world.expectStatus(await world.call('DELETE', `/wishlist/items/${product.id}`, world.customer), 204, 'remove');
  });
});
