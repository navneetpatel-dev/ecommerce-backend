import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it, mock } from 'node:test';
import { randomUUID } from 'node:crypto';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld } from '../../../testHelpers/catalogFixtures';
import { mediaStorage } from '../productMediaRules';
import { productsService } from '../products.service';
import { settingsService } from '@modules/settings/settings.service';
import { ProductQuestion } from '@database/models/productQuestion.model';
import { buildS3Key } from '@core/s3';
import { publicObjectUrl } from '@config/s3';

let world: CatalogWorld;
describe('Products review regression coverage', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => { world = await startCatalogWorld(); });
  after(async () => { await world.close(); });
  afterEach(() => mock.restoreAll());

  it('rejects a moderation decision after product text or a variant changed', async () => {
    const product = await world.draftProduct(world.a);
    await world.call('POST', `/products/${product.id}/submit`, world.a.owner);
    let viewed = (await world.call('GET', `/products/${product.id}`, world.admin)).data;
    await world.call('PATCH', `/products/${product.id}`, world.a.owner, { description: 'Corrected description' });
    let reply = await world.call('POST', `/products/${product.id}/approve`, world.admin, { reviewRevision: viewed.reviewRevision });
    assert.equal(reply.status, 409, reply.text);
    viewed = (await world.call('GET', `/products/${product.id}`, world.admin)).data;
    await world.call('PATCH', `/products/variants/${product.variantId}`, world.a.owner, { price: 99 });
    reply = await world.call('POST', `/products/${product.id}/reject`, world.admin, { reviewRevision: viewed.reviewRevision, rejectionNote: 'Reviewing the earlier price' });
    assert.equal(reply.status, 409, reply.text);
    const fresh = (await world.call('GET', `/products/${product.id}`, world.admin)).data;
    reply = await world.call('POST', `/products/${product.id}/approve`, world.admin, { reviewRevision: fresh.reviewRevision });
    assert.equal(reply.status, 200, reply.text);
    assert.equal((await world.call('GET', `/products/${product.id}`)).data.reviewRevision, undefined);
  });

  it('allows exactly one concurrent moderation decision', async () => {
    const product = await world.draftProduct(world.a);
    await world.call('POST', `/products/${product.id}/submit`, world.a.owner);
    const viewed = (await world.call('GET', `/products/${product.id}`, world.admin)).data;
    const replies = await Promise.all([
      world.call('POST', `/products/${product.id}/approve`, world.admin, { reviewRevision: viewed.reviewRevision }),
      world.call('POST', `/products/${product.id}/reject`, world.admin, { reviewRevision: viewed.reviewRevision, rejectionNote: 'Needs another image' }),
    ]);
    assert.equal(replies.filter((reply) => reply.status === 200).length, 1, JSON.stringify(replies));
  });

  it('does not auto-approve a restored, previously reviewed product', async () => {
    const product = await world.liveProduct(world.a);
    await world.call('POST', `/products/${product.id}/archive`, world.admin, { reason: 'Temporarily removed for review' });
    await world.call('POST', `/products/${product.id}/unarchive`, world.admin);
    const settings = await settingsService.getPlatformSettings();
    mock.method(settingsService, 'getPlatformSettings', async () => ({ ...settings, autoApproveProducts: true }));
    const reply = await world.call('POST', `/products/${product.id}/submit`, world.a.owner);
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.data.status, 'PENDING_APPROVAL');
  });

  it("refuses another vendor media and an unowned draft upload, but accepts the owner draft", async () => {
    const product = await world.draftProduct(world.a);
    const other = await world.draftProduct(world.b);
    mock.method(mediaStorage, 'configured', () => true);
    const image = (id: string) => publicObjectUrl(buildS3Key('products', id, 'images', 'photo.jpg'));
    let reply = await world.call('POST', `/products/${product.id}/images`, world.a.owner, { url: image(other.id) });
    assert.equal(reply.status, 403, reply.text);
    const draftId = randomUUID();
    reply = await world.call('POST', `/products/${product.id}/images`, world.a.owner, { url: image(draftId) });
    assert.equal(reply.status, 403, reply.text);
    await rows('INSERT INTO upload_drafts ("entityType", "entityId", "userId") VALUES (\'products\', :id, :userId) RETURNING "entityId"', { id: draftId, userId: world.a.owner.id });
    reply = await world.call('POST', `/products/${product.id}/images`, world.a.owner, { url: image(draftId) });
    assert.equal(reply.status, 201, reply.text);
  });

  it('enforces the gallery limit across concurrent uploads', async () => {
    const product = await world.draftProduct(world.a);
    const replies = await Promise.all(Array.from({ length: 12 }, (_, index) => world.call('POST', `/products/${product.id}/images`, world.a.owner, { url: `https://example.invalid/${index}.jpg`, isPrimary: true })));
    assert.equal(replies.filter((reply) => reply.status === 201).length, 9);
    const [count] = await rows('SELECT count(*)::int AS total, count(*) FILTER (WHERE "isPrimary")::int AS primary FROM product_images WHERE "productId" = :id AND "deletedAt" IS NULL', { id: product.id });
    assert.equal(count.total, 10);
    assert.equal(count.primary, 1);
  });

  it("releases a failed import SKU so the corrected file can be retried", async () => {
    const category = await world.category();
    const row = { categoryId: category.id, name: `Retry ${unique()}`, description: 'A lamp', basePrice: 100, sku: `RETRY-${unique()}`, stock: 1, imageUrls: ['https://example.invalid/retry.jpg'] };
    const add = mock.method(productsService, 'addImage', async () => { throw new Error('Temporary attachment failure'); });
    let results = await productsService.bulkImportProducts(world.a.id, world.a.owner.id, [row]);
    assert.equal(results[0]?.success, false);
    add.mock.restore();
    results = await productsService.bulkImportProducts(world.a.id, world.a.owner.id, [row]);
    assert.equal(results[0]?.success, true, JSON.stringify(results));
  });

  it('hides public questions and answers when their product is archived', async () => {
    const product = await world.liveProduct(world.a);
    const question = await ProductQuestion.create({ productId: product.id, userId: world.customer.id, question: 'Does this include a cable?', status: 'PUBLISHED' });
    assert.equal((await world.call('GET', `/product-qna/products/${product.id}/questions`)).status, 200);
    await world.call('POST', `/products/${product.id}/archive`, world.admin, { reason: 'Removed pending catalog review' });
    assert.equal((await world.call('GET', `/product-qna/products/${product.id}/questions`)).status, 404);
    assert.equal((await world.call('GET', `/product-qna/questions/${question.id}/answers`)).status, 404);
  });
});
