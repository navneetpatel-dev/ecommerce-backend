import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import { settingsService } from '@modules/settings/settings.service';
import { notificationsService } from '@modules/notifications/notifications.service';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
type Mail = { type: string; userId?: string | null; templateData?: Record<string, unknown> };
let sent: Mail[] = [];

describe('listings and an archived category', { skip: SKIP_ON_DEV_DB }, () => {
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

  const settle = () => new Promise((resolve) => setTimeout(resolve, 500));
  const archive = async (categoryId: string, body: Record<string, unknown> = {}) =>
    world.expectStatus(await world.call('PATCH', `/categories/${categoryId}`, world.admin, { status: 'ARCHIVED', ...body }), 200, 'archive category');
  const status = async (id: string) => (await rows<{ status: string }>('SELECT status FROM products WHERE id = :id', { id }))[0]!.status;

  it('tells each vendor whose listings left the shop, including those in subcategories', async () => {
    const parent = await world.category();
    const child = await world.category({ parentId: parent.id });
    const mine = await world.liveProduct(world.a, { categoryId: parent.id });
    const below = await world.liveProduct(world.a, { categoryId: child.id });
    const theirs = await world.liveProduct(world.b, { categoryId: child.id });
    await world.draftProduct(world.b, { categoryId: parent.id });
    sent = [];
    await archive(parent.id, { cascade: true });
    await settle();
    const told = sent.filter((mail) => mail.type === 'PRODUCT_CATEGORY_ARCHIVED');
    const of = (userId: string) => told.filter((mail) => mail.userId === userId);
    assert.equal(of(world.a.owner.id).length, 1, JSON.stringify(told));
    assert.equal(of(world.a.owner.id)[0]!.templateData?.count, 2);
    for (const product of [mine, below]) assert.ok(String(of(world.a.owner.id)[0]!.templateData?.productNames).includes(product.name));
    assert.equal(of(world.b.owner.id)[0]!.templateData?.count, 1);
    assert.ok(String(of(world.b.owner.id)[0]!.templateData?.productNames).includes(theirs.name));
    assert.equal(of(world.b.owner.id)[0]!.templateData?.categoryName, (await rows<{ name: string }>('SELECT name FROM categories WHERE id = :id', { id: parent.id }))[0]!.name);

    sent = [];
    await archive(parent.id);
    await settle();
    assert.equal(sent.filter((mail) => mail.type === 'PRODUCT_CATEGORY_ARCHIVED').length, 0, 'only when it changes');
  });

  it('says beforehand what archiving a whole tree takes off sale, matching who is then emailed', async () => {
    const department = await world.category();
    const shelf = await world.category({ parentId: department.id });
    const corner = await world.category({ parentId: shelf.id });
    const closed = await world.category({ parentId: department.id });
    // Already off sale with its own category: archiving the department takes nothing more.
    await world.liveProduct(world.a, { categoryId: closed.id });
    await archive(closed.id);
    await world.liveProduct(world.a, { categoryId: shelf.id });
    const paused = await world.liveProduct(world.a, { categoryId: corner.id });
    world.expectStatus(await world.call('POST', `/products/${paused.id}/pause`, world.a.owner, {}), 200, 'pause');
    await world.liveProduct(world.b, { categoryId: corner.id });
    const waiting = await world.draftProduct(world.b, { categoryId: department.id });
    world.expectStatus(await world.call('POST', `/products/${waiting.id}/submit`, world.b.owner), 200, 'submit');
    await world.draftProduct(world.b, { categoryId: department.id });
    assert.deepEqual([await status(paused.id), await status(waiting.id)], ['PAUSED', 'PENDING_APPROVAL']);

    const impact = (await world.call('GET', `/categories/admin/${department.id}/impact`, world.admin)).data as Json;
    assert.deepEqual(impact.archive, { liveListings: 2, waitingListings: 2, sellers: 2, subcategories: 2 });

    await settle();
    sent = [];
    await archive(department.id, { cascade: true });
    await settle();
    const told = sent.filter((mail) => mail.type === 'PRODUCT_CATEGORY_ARCHIVED');
    assert.equal(new Set(told.map((mail) => mail.userId)).size, impact.archive.sellers);
    assert.equal(
      told.reduce((sum, mail) => sum + Number(mail.templateData?.count), 0),
      impact.archive.liveListings + impact.archive.waitingListings,
    );
  });

  it('shows the vendor why an approved listing is off sale, and shoppers nothing', async () => {
    const product = await world.liveProduct(world.a);
    const view = async () => (await world.call('GET', `/products/${product.id}`, world.a.owner)).data as Json;
    assert.equal((await view()).offSaleReason, null);
    await archive(product.categoryId);
    assert.equal((await view()).offSaleReason, 'CATEGORY_ARCHIVED');
    const list = (await world.call('GET', `/products?vendorId=${world.a.id}&limit=100`, world.a.owner)).data as Json[];
    assert.equal(list.find((row) => row.id === product.id).offSaleReason, 'CATEGORY_ARCHIVED');
  });

  it('refuses to approve a listing into an archived category', async () => {
    const product = await world.draftProduct(world.a);
    world.expectStatus(await world.call('POST', `/products/${product.id}/submit`, world.a.owner), 200, 'submit');
    await archive(product.categoryId);
    sent = [];
    const reply = await world.call('POST', `/products/${product.id}/approve`, world.admin, {});
    assert.equal(reply.status, 422, reply.text);
    await settle();
    assert.equal(await status(product.id), 'PENDING_APPROVAL');
    assert.ok(!sent.some((mail) => mail.type === 'PRODUCT_APPROVED'));
  });

  it('refuses to submit one, with or without automatic approval', async () => {
    const product = await world.draftProduct(world.a);
    await archive(product.categoryId);
    assert.equal((await world.call('POST', `/products/${product.id}/submit`, world.a.owner)).status, 422);
    const settings = await settingsService.getPlatformSettings();
    const auto = mock.method(settingsService, 'getPlatformSettings', async () => ({ ...settings, autoApproveProducts: true }));
    assert.equal((await world.call('POST', `/products/${product.id}/submit`, world.a.owner)).status, 422);
    auto.mock.restore();
    assert.equal(await status(product.id), 'DRAFT');
  });
});
