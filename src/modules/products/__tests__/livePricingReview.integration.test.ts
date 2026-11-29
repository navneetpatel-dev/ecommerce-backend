import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import { notificationsService } from '@modules/notifications/notifications.service';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
type Mail = { type: string; referenceId: string; templateData?: Record<string, unknown> };
let sent: Mail[] = [];

/** What a listing costs, and how it is taxed and paid for, only goes on sale after a review. */
describe('a vendor changing the pricing of a live listing', { skip: SKIP_ON_DEV_DB }, () => {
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

  const listing = () => world.liveProduct(world.a, { price: 200 });
  const status = async (id: string) =>
    (await rows<{ status: string }>('SELECT status FROM products WHERE id = :id', { id }))[0]!.status;
  const audits = (id: string) =>
    rows<{ metadata: Json }>(
      `SELECT metadata FROM audit_logs WHERE "entityId" = :id AND action = 'PRODUCT_SENT_BACK_FOR_REVIEW' ORDER BY "createdAt"`,
      { id },
    );
  const edit = (id: string, body: unknown) => world.call('PATCH', `/products/${id}`, world.a.owner, body);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

  const changes: Array<[string, (product: { id: string; variantId: string }) => Promise<unknown>]> = [
    ['category', async ({ id }) => edit(id, { categoryId: (await world.category()).id })],
    ['HSN code', ({ id }) => edit(id, { hsnCode: '7323' })],
    ['MRP', ({ id }) => edit(id, { compareAtPrice: 999 })],
    ['cash on delivery', ({ id }) => edit(id, { codEnabled: false })],
    ['variant price', ({ variantId }) => world.call('PATCH', `/products/variants/${variantId}`, world.a.owner, { price: 210 })],
    ['new variant', ({ id }) => world.call('POST', `/products/${id}/variants`, world.a.owner, { sku: `FX-${unique()}`, price: 220, stock: 1 })],
  ];

  for (const [what, change] of changes) {
    it(`takes the listing off sale for review: ${what}`, async () => {
      const product = await listing();
      const reply = (await change(product)) as { status: number; text: string };
      assert.ok(reply.status < 300, reply.text);
      await settle();
      assert.equal(await status(product.id), 'PENDING_APPROVAL');
      assert.equal((await world.call('GET', `/products/slug/${product.slug}`)).status, 404);
      const [audit] = await audits(product.id);
      assert.ok(audit, 'recorded');
      assert.ok(audit.metadata.changes.length > 0, JSON.stringify(audit.metadata));
      assert.ok(sent.some((mail) => mail.type === 'ADMIN_PRODUCT_REVIEW_REQUESTED'), JSON.stringify(sent.map((m) => m.type)));
      world.expectStatus(await world.call('POST', `/products/${product.id}/approve`, world.admin, {}), 200, 'approve');
      assert.equal(await status(product.id), 'LIVE');
    });
  }

  it('records what a price was and what it became', async () => {
    const product = await listing();
    await world.call('PATCH', `/products/variants/${product.variantId}`, world.a.owner, { price: 250 });
    const [audit] = await audits(product.id);
    assert.deepEqual(
      audit!.metadata.changes.map((line: Json) => [line.field, Number(line.before), Number(line.after)]),
      [['variant price', 200, 250]],
    );
  });

  it('leaves the listing on sale for text, stock and values sent back unchanged', async () => {
    const product = await listing();
    const [row] = await rows<{ categoryId: string; basePrice: string }>('SELECT "categoryId", "basePrice" FROM products WHERE id = :id', { id: product.id });
    world.expectStatus(
      await edit(product.id, { categoryId: row!.categoryId, basePrice: Number(row!.basePrice), hsnCode: null, description: 'Better words' }),
      200, 'text',
    );
    world.expectStatus(await world.call('PATCH', `/products/variants/${product.variantId}`, world.a.owner, { price: 200, stock: 4, expectedStock: 10 }), 200, 'stock');
    world.expectStatus(await world.call('PATCH', `/inventory/variants/${product.variantId}/stock`, world.a.owner, { stock: 6, expectedStock: 4 }), 200, 'inventory');
    assert.equal(await status(product.id), 'LIVE');
    assert.equal((await audits(product.id)).length, 0);
  });

  it('does not send a platform change, or a draft, to review', async () => {
    const product = await listing();
    world.expectStatus(
      await world.call('PATCH', `/products/variants/${product.variantId}`, world.admin, { price: 230, changeReason: 'Corrected a price list error' }),
      200, 'admin price',
    );
    assert.equal(await status(product.id), 'LIVE');
    const draft = await world.draftProduct(world.a);
    world.expectStatus(await edit(draft.id, { hsnCode: '7323' }), 200, 'draft');
    assert.equal(await status(draft.id), 'DRAFT');
  });
});
