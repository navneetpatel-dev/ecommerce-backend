import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import { notificationsService } from '@modules/notifications/notifications.service';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';
import { productsService } from '../products.service';

let world: CatalogWorld;
type Mail = { type: string; userId?: string | null; templateData?: Record<string, unknown> };
let sent: Mail[] = [];

describe('taking a listing off sale', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
    mock.method(notificationsService, 'enqueue', (async (mail: Mail) => (sent.push(mail), {} as never)) as never);
  });
  beforeEach(() => {
    sent = [];
  });
  after(async () => {
    mock.restoreAll();
    await world.close();
  });

  const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
  const state = async (id: string) =>
    (await rows<{ status: string; pausedAt: Date | null; archiveReason: string | null }>(
      'SELECT status, "pausedAt", "archiveReason" FROM products WHERE id = :id', { id },
    ))[0]!;
  const shopperSees = async (slug: string) => (await world.call('GET', `/products/slug/${slug}`)).status;
  const act = (id: string, action: string, who = world.a.owner, body?: unknown) => world.call('POST', `/products/${id}/${action}`, who, body);

  it('fills recent history with visible products after a vendor pauses the latest one', async () => {
    const earlier = await world.liveProduct(world.a);
    const latest = await world.liveProduct(world.a);
    for (const product of [earlier, latest]) {
      world.expectStatus(await world.call('POST', '/products/recently-viewed', world.customer, { productId: product.id }), 204, 'view');
    }
    const first = async () => (await productsService.getRecentlyViewedProducts(world.customer.id, 1)).map((item) => item.id);
    assert.deepEqual(await first(), [latest.id]);
    world.expectStatus(await act(latest.id, 'pause'), 200, 'pause');
    assert.deepEqual(await first(), [earlier.id]);
    world.expectStatus(await act(latest.id, 'resume'), 200, 'resume');
    assert.deepEqual(await first(), [latest.id]);
  });

  it('lets the vendor pause and resume without another review', async () => {
    const product = await world.liveProduct(world.a);
    world.expectStatus(await act(product.id, 'pause'), 200, 'pause');
    assert.equal((await state(product.id)).status, 'PAUSED');
    assert.equal(await shopperSees(product.slug), 404);
    const cart = await world.call('POST', '/cart/items', world.customer, { variantId: product.variantId, quantity: 1 });
    assert.notEqual(cart.status, 201, cart.text);
    world.expectStatus(await act(product.id, 'resume'), 200, 'resume');
    assert.deepEqual(await state(product.id), { status: 'LIVE', pausedAt: null, archiveReason: null });
    assert.equal(await shopperSees(product.slug), 200);
  });

  it('requires an approved listing and restricts writes to the owner or Super Admin', async () => {
    const draft = await world.draftProduct(world.a);
    assert.equal((await act(draft.id, 'pause')).status, 422);
    assert.equal((await act(draft.id, 'pause', world.admin)).status, 422);

    const product = await world.liveProduct(world.a);
    assert.equal((await act(product.id, 'resume')).status, 422);
    assert.equal((await act(product.id, 'pause', world.b.owner)).status, 403);
    world.expectStatus(await act(product.id, 'pause', world.admin), 200, 'admin pause');
    assert.equal((await state(product.id)).status, 'PAUSED');
    assert.equal((await act(product.id, 'resume', world.b.owner)).status, 403);
    world.expectStatus(await act(product.id, 'resume', world.admin), 200, 'admin resume');
    assert.equal((await state(product.id)).status, 'LIVE');
  });

  it('records a content edit made while paused and tells the reviewers', async () => {
    const product = await world.liveProduct(world.a);
    await act(product.id, 'pause');
    world.expectStatus(await world.call('PATCH', `/products/${product.id}`, world.a.owner, { description: 'Rewritten' }), 200, 'edit');
    await settle();
    assert.equal((await state(product.id)).status, 'PAUSED');
    assert.ok(sent.some((mail) => mail.type === 'ADMIN_VENDOR_PRODUCT_EDITED'));
  });

  it('reviews a price changed while paused, and leaves it paused once approved', async () => {
    const product = await world.liveProduct(world.a);
    await act(product.id, 'pause');
    await world.call('PATCH', `/products/variants/${product.variantId}`, world.a.owner, { price: 130 });
    assert.equal((await state(product.id)).status, 'PENDING_APPROVAL');
    assert.equal((await act(product.id, 'resume')).status, 422);
    await world.approve(product.id);
    assert.equal((await state(product.id)).status, 'PAUSED');
    assert.equal(await shopperSees(product.slug), 404);
    world.expectStatus(await act(product.id, 'resume'), 200, 'resume');
    assert.equal(await shopperSees(product.slug), 200);
  });

  it('will not resume into an archived category', async () => {
    const product = await world.liveProduct(world.a);
    await act(product.id, 'pause');
    await rows("UPDATE categories SET status = 'ARCHIVED' WHERE id = :id RETURNING id", { id: product.categoryId });
    assert.equal((await act(product.id, 'resume')).status, 422);
  });

  it('needs a reason to archive, tells the vendor, and only the platform can undo it', async () => {
    const product = await world.liveProduct(world.a);
    assert.equal((await act(product.id, 'archive', world.admin)).status, 422);
    assert.equal((await act(product.id, 'archive', world.admin, { reason: 'no' })).status, 422);
    world.expectStatus(await act(product.id, 'archive', world.admin, { reason: 'The photos show another brand' }), 200, 'archive');
    await settle();
    const mail = sent.find((entry) => entry.type === 'PRODUCT_ARCHIVED_BY_PLATFORM' && entry.userId === world.a.owner.id);
    assert.ok(mail, JSON.stringify(sent));
    assert.equal(mail.templateData?.reason, 'The photos show another brand');
    const mine = (await world.call('GET', `/products/${product.id}`, world.a.owner)).data as Json;
    assert.equal(mine.archiveReason, 'The photos show another brand');
    for (const action of ['resume', 'unarchive', 'submit']) assert.notEqual((await act(product.id, action)).status, 200, action);
    world.expectStatus(await act(product.id, 'unarchive', world.admin), 200, 'unarchive');
    assert.deepEqual(await state(product.id), { status: 'DRAFT', pausedAt: null, archiveReason: null });
  });
});
