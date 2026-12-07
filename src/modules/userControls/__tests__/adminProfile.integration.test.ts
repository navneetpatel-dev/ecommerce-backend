import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
const REASON = 'Customer asked us in writing to fix this';

describe('admin profile edit, anonymize and export', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  const edit = (id: string, body: unknown, who = world.admin) => world.call('PATCH', `/users/${id}/admin-profile`, who, body);
  const anonymize = (id: string, body: unknown, who = world.admin) => world.call('POST', `/users/${id}/anonymize`, who, body);

  it('is for admins only, with a reason, and refuses empty or unknown changes', async () => {
    const target = await world.createActor('CUSTOMER');
    const vendor = await world.createVendor();
    for (const [call, body] of [[edit, { name: 'X Y', reason: REASON }], [anonymize, { confirmEmail: 'a@b.co', reason: REASON }]] as const) {
      assert.equal((await call(target.id, body, null as never)).status, 401);
      assert.equal((await call(target.id, body, world.customer)).status, 403);
      assert.equal((await call(target.id, body, vendor.owner)).status, 403);
    }
    for (const bad of [{ reason: REASON }, { name: 'New Name' }, { name: 'New Name', reason: 'short' }, { name: 'N', reason: REASON, role: 'SUPER_ADMIN' }, { email: 'not-an-email', reason: REASON }]) {
      assert.equal((await edit(target.id, bad)).status, 422, JSON.stringify(bad));
    }
    assert.equal((await edit(world.admin.id, { name: 'Me Myself', reason: REASON })).status, 403, 'not on yourself');
  });

  it('changes name and phone, and an email change needs re-verification and signs the person out', async () => {
    const target = await world.createActor('CUSTOMER');
    world.expectStatus(await edit(target.id, { name: 'Renamed Person', phone: '+919876543210', reason: REASON }), 200, 'name and phone');
    let row = (await rows<{ name: string; phone: string; emailVerified: boolean; sessionVersion: number }>('SELECT name, phone, "emailVerified", "sessionVersion" FROM users WHERE id = :id', { id: target.id }))[0]!;
    assert.equal(row.name, 'Renamed Person');
    assert.equal((await edit(target.id, { name: 'Renamed Person', reason: REASON })).status, 422, 'nothing changed');

    const email = `renamed-${Date.now()}@yopmail.com`;
    world.expectStatus(await edit(target.id, { email, reason: REASON }), 200, 'email');
    row = (await rows<typeof row>('SELECT name, phone, "emailVerified", "sessionVersion" FROM users WHERE id = :id', { id: target.id }))[0]!;
    assert.equal(row.emailVerified, false);
    assert.ok(row.sessionVersion >= 1, 'signed out');
    assert.equal((await world.call('GET', '/users/profile', target)).status, 401, 'the old token no longer works');
    const taken = await edit(world.customer.id, { email, reason: REASON });
    assert.equal(taken.status, 422, 'an email another account has');
    const log = await rows<{ metadata: { changedFields: string[] } }>(`SELECT metadata FROM audit_logs WHERE "entityId" = :id AND action = 'USER_PROFILE_EDITED_BY_ADMIN' ORDER BY "createdAt" DESC LIMIT 1`, { id: target.id });
    assert.ok(log[0]!.metadata.changedFields.includes('email'), 'the log names the field that changed');
    assert.ok(!JSON.stringify(log[0]!.metadata).includes(email), 'and never the address itself');
  });

  it('anonymizes only after the email is typed, scrubs the person, and keeps the account', async () => {
    const target = await world.createActor('CUSTOMER');
    const [{ email }] = await rows<{ email: string }>('SELECT email FROM users WHERE id = :id', { id: target.id }) as [{ email: string }];
    assert.equal((await anonymize(target.id, { confirmEmail: 'other@yopmail.com', reason: REASON })).status, 422, 'wrong email');
    assert.equal((await anonymize(target.id, { confirmEmail: email, reason: 'short' })).status, 422);
    world.expectStatus(await anonymize(target.id, { confirmEmail: email, reason: REASON }), 200, 'anonymize');
    const row = (await rows<{ name: string; email: string; phone: string | null; status: string; anonymizedAt: Date | null; passwordHash: string | null }>('SELECT name, email, phone, status, "anonymizedAt", "passwordHash" FROM users WHERE id = :id', { id: target.id }))[0]!;
    assert.match(row.email, /anonymized\.invalid$/);
    assert.equal(row.phone, null);
    assert.equal(row.passwordHash, null);
    assert.equal(row.status, 'BLOCKED');
    assert.ok(row.anonymizedAt);
    assert.equal((await anonymize(target.id, { confirmEmail: email, reason: REASON })).status, 422, 'already done');
    assert.equal((await edit(target.id, { name: 'Back Again', reason: REASON })).status, 422, 'cannot be edited after');
  });

  it('refuses to anonymize a customer with an order in progress, and never a staff account', async () => {
    const product = await world.liveProduct(world.a);
    world.expectStatus(await world.call('POST', '/cart/items', world.customer, { variantId: product.variantId, quantity: 1 }), 201, 'add');
    world.expectStatus(await world.call('POST', '/checkout', world.customer, { shippingAddressId: world.addressId, paymentMethod: 'COD' }, { 'idempotency-key': world.requestId() }), 201, 'order');
    const [{ email }] = await rows<{ email: string }>('SELECT email FROM users WHERE id = :id', { id: world.customer.id }) as [{ email: string }];
    const refused = await anonymize(world.customer.id, { confirmEmail: email, reason: REASON });
    assert.equal(refused.status, 422);
    assert.match(refused.error.message, /in progress/);
    const vendor = await world.createVendor();
    const [{ email: ownerEmail }] = await rows<{ email: string }>('SELECT email FROM users WHERE id = :id', { id: vendor.owner.id }) as [{ email: string }];
    assert.equal((await anonymize(vendor.owner.id, { confirmEmail: ownerEmail, reason: REASON })).status, 422, 'vendor owners are not customers');
  });
});
