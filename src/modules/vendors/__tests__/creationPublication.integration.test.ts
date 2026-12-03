import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Product } from '@database/models';
import { creationWorld, type CreationWorld } from '../../../testHelpers/creationWorld';
import { SKIP_ON_DEV_DB } from '../../../testHelpers/catalogFixtures';
let w: CreationWorld;
describe('a newly created store through normal publication', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    w = await creationWorld();
  });
  after(async () => w?.close());
  it('V15: KYC review and replacement control the new owner publication and public eligibility', async () => {
    const password = 'PublicationFixture123!';
    const input = w.vendor();
    const created = await w.call('POST', '/vendors', {
      ...input,
      owner: { ...input.owner, onboardingMode: 'PASSWORD', password, emailVerified: true, mustChangePassword: false },
    });
    assert.equal(created.status, 201);
    const vendorId = created.body.data.vendor.id;
    const login = await w.call('POST', '/auth/login', { email: input.owner.email, password }, null);
    assert.equal(login.status, 200);
    assert.equal(login.body.data.user.role, 'VENDOR_OWNER');
    const token = login.body.data.accessToken;
    assert.equal((await w.call('GET', '/vendors/me', undefined, token)).status, 200);
    assert.equal((await w.call('PATCH', `/vendors/${vendorId}/approve`, {})).status, 422);
    const types = created.body.data.requiredDocumentTypes as string[];
    let firstId = '';
    const firstType = types[0]!;
    for (const type of types) {
      const uploaded = await w.call('POST', '/vendors/me/documents', { type, url: 'https://example.invalid/fixture-document.pdf' }, token);
      assert.equal(uploaded.status, 201);
      const id = uploaded.body.data.id;
      if (type === firstType) {
        firstId = id;
        assert.equal((await w.call('PATCH', `/vendors/documents/${id}/reject`, { reason: 'Fixture reupload requested' })).status, 200);
        assert.equal(
          (await w.call('POST', '/vendors/me/documents', { type, url: 'https://example.invalid/reuploaded.pdf' }, token)).status,
          201,
        );
      }
      assert.equal((await w.call('PATCH', `/vendors/documents/${id}/verify`, {})).status, 200);
    }
    assert.equal((await w.call('PATCH', `/vendors/${vendorId}/approve`, {})).status, 200);
    const draft = await w.call(
      'POST',
      '/products',
      { categoryId: w.category.id, name: `New store product ${randomUUID()}`, description: 'Publication fixture', basePrice: 100 },
      token,
    );
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    const id = draft.body.data.id;
    assert.equal(
      (await w.call('POST', `/products/${id}/variants`, { sku: `PUB-${randomUUID()}`, price: 100, stock: 10 }, token)).status,
      201,
    );
    assert.equal(
      (await w.call('POST', `/products/${id}/images`, { url: 'https://example.invalid/fixture-product.jpg', isPrimary: true }, token))
        .status,
      201,
    );
    assert.equal((await w.call('POST', `/products/${id}/submit`, {}, token)).status, 200);
    if ((await Product.findByPk(id))?.status !== 'LIVE') {
      const review = await w.call('GET', `/products/${id}`);
      assert.equal(review.status, 200);
      const { reviewRevision } = review.body.data;
      assert.ok(reviewRevision);
      assert.equal((await w.call('POST', `/products/${id}/approve`, { reviewRevision })).status, 200);
    }
    assert.equal((await w.call('GET', `/products/${id}`, undefined, null)).status, 200);
    assert.equal(
      (await w.call('POST', '/vendors/me/documents', { type: firstType, url: 'https://example.invalid/replacement.pdf' }, token)).status,
      201,
    );
    assert.equal((await w.call('GET', `/products/${id}`, undefined, null)).status, 404);
    assert.equal((await w.call('PATCH', `/vendors/documents/${firstId}/verify`, {})).status, 200);
    assert.equal((await w.call('GET', `/products/${id}`, undefined, null)).status, 200);
  });
});
