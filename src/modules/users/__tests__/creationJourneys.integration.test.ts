import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { sequelize, User, Role, Vendor, Address, NotificationLog, DocumentRequirement, Category } from '@database/models';
import { creationWorld, type CreationWorld } from '../../../testHelpers/creationWorld';
import { SKIP_ON_DEV_DB } from '../../../testHelpers/catalogFixtures';
import { prepareCreationIntent } from '@modules/notifications/prepareCreationIntent';
import { authService } from '@modules/auth/auth.service';
import { otpService } from '@modules/auth/otp.service';
import { buildKycChecklist } from '@modules/vendors/documentRequirements';
let w: CreationWorld;
const password = 'CreationJourney123!';
const tokenOf = (url: string) => new URL(url).searchParams.get('token')!;
async function createdUser(extra: Record<string, unknown> = {}) {
  const input = { ...w.user(), ...extra };
  const reply = await w.call('POST', '/users', input);
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  const user = (await User.findByPk(reply.body.data.id))!;
  return { input, reply, user };
}
describe('super admin creation and normal-flow journeys', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    w = await creationWorld();
  });
  after(async () => w?.close());
  for (const verified of [false, true])
    it(`PASSWORD creation verified=${verified} preserves flags and correct notification`, async () => {
      const { user, reply } = await createdUser({
        onboardingMode: 'PASSWORD',
        password,
        emailVerified: verified,
        mustChangePassword: true,
      });
      assert.equal(user.mustChangePassword, true);
      assert.equal(user.emailVerified, verified);
      assert.equal(reply.body.data.role, 'CUSTOMER');
      assert.equal(reply.body.data.creation.outcome, 'CREATED');
      const log = await NotificationLog.findOne({ where: { userId: user.id } });
      assert.equal(log?.type, verified ? 'WELCOME' : 'EMAIL_VERIFICATION');
      assert.equal(reply.body.data.passwordHash, undefined);
    });
  it('verified initial-password login is restricted until password completion replaces the session', async () => {
    const { user } = await createdUser({ onboardingMode: 'PASSWORD', password, emailVerified: true, mustChangePassword: true });
    const login = await w.call('POST', '/auth/login', { email: user.email, password }, null);
    assert.equal(login.status, 200);
    const old = login.body.data.accessToken;
    assert.match(login.headers.get('set-cookie')!, /HttpOnly/);
    const me = await w.call('GET', '/auth/me', undefined, old);
    assert.equal(me.body.data.mustChangePassword, true);
    assert.equal(
      (await w.call('POST', '/users/addresses', { line1: '1 Test Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' }, old))
        .status,
      403,
    );
    const complete = await w.call('POST', '/auth/change-password', { currentPassword: password, newPassword: 'UpdatedJourney123!' }, old);
    assert.equal(complete.status, 200);
    assert.ok(complete.body.data.session?.accessToken);
    assert.match(complete.headers.get('set-cookie')!, /HttpOnly/);
    assert.equal((await w.call('GET', '/auth/me', undefined, old)).status, 401);
    const next = complete.body.data.session.accessToken;
    assert.equal((await w.call('GET', '/auth/me', undefined, next)).body.data.mustChangePassword, false);
    assert.equal(
      (await w.call('POST', '/users/addresses', { line1: '1 Test Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' }, next))
        .status,
      201,
    );
  });
  it('OTP and Google-style session issuance preserve forced change and the same backend restriction', async () => {
    const { user } = await createdUser({ onboardingMode: 'PASSWORD', password, emailVerified: true, mustChangePassword: true });
    const otp = await sequelize.transaction((t) => otpService.issueCodeForUser(user.id, 'LOGIN', t));
    const session = await authService.loginWithOtp(user.email, otp.code);
    assert.equal(session.user.mustChangePassword, true);
    assert.equal((await w.call('PATCH', '/users/me', { name: 'No bypass' }, session.accessToken)).status, 403);
    const loaded = (await User.findByPk(user.id, { include: [{ model: Role, as: 'role' }] }))!;
    const google = await authService.issueSessionFromUser(loaded);
    assert.equal(google.user.mustChangePassword, true);
    assert.equal((await w.call('PATCH', '/users/me', { name: 'No bypass' }, google.accessToken)).status, 403);
  });
  it('INVITE setup proves email ownership, completes once and schedules one welcome', async () => {
    const { user, reply } = await createdUser();
    const data = await prepareCreationIntent(reply.body.data.creation.notification.id);
    const token = tokenOf(data!.actionUrl!);
    assert.equal((await w.call('POST', '/auth/reset-password', { token, newPassword: password }, null)).status, 200);
    assert.equal((await w.call('POST', '/auth/reset-password', { token, newPassword: password }, null)).status, 422);
    await user.reload();
    assert.equal(user.emailVerified, true);
    assert.equal(user.mustChangePassword, false);
    assert.equal(await NotificationLog.count({ where: { userId: user.id, type: 'WELCOME' } }), 1);
  });
  it('case-insensitive duplicate and deleted-account restoration preserve one identity', async () => {
    const { user, input } = await createdUser();
    assert.equal((await w.call('POST', '/users', { ...input, email: input.email.toUpperCase() })).status, 422);
    await user.destroy();
    assert.equal((await w.call('POST', '/users', input)).body.error.code, 'DELETED_ACCOUNT_EXISTS');
    const restored = await w.call('POST', '/users', { ...input, restoreIfDeleted: true });
    assert.equal(restored.status, 201);
    assert.equal(restored.body.data.id, user.id);
    assert.equal(restored.body.data.creation.outcome, 'RESTORED');
    assert.equal(await User.count({ where: { email: user.email }, paranoid: false }), 1);
  });
  it('blocked deleted accounts cannot be restored', async () => {
    const { user, input } = await createdUser();
    await user.update({ status: 'BLOCKED' });
    await user.destroy();
    const reply = await w.call('POST', '/users', { ...input, restoreIfDeleted: true });
    assert.equal(reply.status, 422);
    assert.equal(await User.findByPk(user.id), null);
  });
  it('an old verification link cannot verify a restored account', async () => {
    const { user, reply, input } = await createdUser({ onboardingMode: 'PASSWORD', password, emailVerified: false });
    const prepared = await prepareCreationIntent(reply.body.data.creation.notification.id);
    await user.destroy();
    assert.equal((await w.call('POST', '/users', { ...input, restoreIfDeleted: true })).status, 201);
    assert.equal((await w.call('POST', '/auth/verify-email', { token: tokenOf(prepared!.actionUrl!) }, null)).status, 422);
  });
  it('normal signup and verification use the same durable versioned contract', async () => {
    const email = `normal-${randomUUID()}@example.invalid`;
    const reply = await w.call('POST', '/auth/register', { name: 'Normal customer', email, password }, null);
    assert.equal(reply.status, 201);
    const user = (await User.findOne({ where: { email } }))!;
    const log = (await NotificationLog.findOne({ where: { userId: user.id, type: 'EMAIL_VERIFICATION' } }))!;
    const prepared = await prepareCreationIntent(log.id);
    const body = { token: tokenOf(prepared!.actionUrl!) };
    assert.equal((await w.call('POST', '/auth/verify-email', body, null)).status, 200);
    assert.equal((await w.call('POST', '/auth/verify-email', body, null)).status, 200);
    assert.equal(await NotificationLog.count({ where: { userId: user.id, type: 'WELCOME' } }), 1);
  });
  it('admin and self-service registration racing for one customer create just one store', async () => {
    const { user } = await createdUser({ onboardingMode: 'PASSWORD', password, emailVerified: true, mustChangePassword: false });
    const token = w.tokenFor(user);
    const base = w.vendor();
    const admin = { ...base, ownerMode: 'EXISTING_USER', existingUserId: user.id, owner: undefined };
    const normal = { ...base, owner: undefined, ownerMode: undefined, businessName: `Self ${randomUUID()}` };
    const results = await Promise.all([w.call('POST', '/vendors', admin), w.call('POST', '/vendors/register', normal, token)]);
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal(results.filter((r) => r.status === 422).length, 1);
    await user.reload();
    assert.ok(user.vendorId);
    assert.equal(await Vendor.count({ where: { id: user.vendorId! } }), 1);
  });
  it('promotion retains buyer addresses and old tokens gain only the current vendor context', async () => {
    const { user } = await createdUser({ onboardingMode: 'PASSWORD', password, emailVerified: true, mustChangePassword: false });
    const old = w.tokenFor(user);
    const address = await Address.create({
      userId: user.id,
      line1: 'Buyer history',
      city: 'Mumbai',
      state: 'Maharashtra',
      country: 'India',
      pincode: '400001',
      isDefault: true,
    } as never);
    const base = w.vendor();
    const created = await w.call('POST', '/vendors', { ...base, ownerMode: 'EXISTING_USER', owner: undefined, existingUserId: user.id });
    assert.equal(created.status, 201);
    const me = await w.call('GET', '/auth/me', undefined, old);
    assert.equal(me.body.data.role, 'VENDOR_OWNER');
    assert.equal(me.body.data.vendorId, created.body.data.vendor.id);
    assert.equal((await Address.findByPk(address.id))?.userId, user.id);
    assert.equal((await w.call('POST', '/users', w.user(), old)).status, 403);
  });
  it('selected nested categories inherit requirements and archived ancestors are refused', async () => {
    const parent = await Category.create({ name: `Regulated ${randomUUID()}`, slug: randomUUID(), status: 'ACTIVE' } as never);
    const child = await Category.create({
      name: `Nested ${randomUUID()}`,
      slug: randomUUID(),
      parentId: parent.id,
      status: 'ACTIVE',
    } as never);
    await DocumentRequirement.create({
      entityType: null,
      categoryId: parent.id,
      documentType: 'FSSAI_LICENSE',
      isMandatory: true,
    } as never);
    const input = { ...w.vendor(), categoryIds: [child.id, child.id] };
    const reply = await w.call('POST', '/vendors', input);
    assert.equal(reply.status, 201);
    assert.ok(reply.body.data.requiredDocumentTypes.includes('FSSAI_LICENSE'));
    await parent.update({ status: 'ARCHIVED' });
    assert.equal((await w.call('POST', '/vendors', { ...w.vendor(), categoryIds: [child.id] })).status, 422);
  });
  it('new stores cannot approve until the current documents are verified; replacement stops eligibility', async () => {
    const reply = await w.call('POST', '/vendors', w.vendor());
    assert.equal(reply.status, 201);
    const id = reply.body.data.vendor.id;
    assert.equal((await w.call('PATCH', `/vendors/${id}/approve`, {})).status, 422);
    const checklist = await buildKycChecklist(id, 'SOLE_PROPRIETORSHIP');
    let docId = '';
    let docType = '';
    for (const type of checklist.requiredDocumentTypes) {
      const uploaded = await w.call('POST', `/vendors/${id}/documents`, { type, url: 'https://example.invalid/fixture-document.pdf' });
      assert.equal(uploaded.status, 201);
      docId = uploaded.body.data.id;
      docType = type;
      assert.equal((await w.call('PATCH', `/vendors/documents/${docId}/verify`, {})).status, 200);
    }
    assert.equal((await w.call('PATCH', `/vendors/${id}/approve`, { commissionRate: 0 })).status, 200);
    assert.equal((await Vendor.findByPk(id))?.kycVerified, true);
    assert.equal(
      (await w.call('POST', `/vendors/${id}/documents`, { type: docType, url: 'https://example.invalid/replacement.pdf' })).status,
      201,
    );
    assert.equal((await Vendor.findByPk(id))?.kycVerified, false);
    assert.equal((await w.call('PATCH', `/vendors/documents/${docId}/reject`, { reason: 'Fixture rejection' })).status, 200);
    assert.equal((await buildKycChecklist(id, 'SOLE_PROPRIETORSHIP')).isComplete, false);
  });
  it('Unicode names keep stable nonempty slugs and normalized name uniqueness under a race', async () => {
    const name = `दुकान ${randomUUID()}`;
    const base = w.vendor();
    const [a, b] = await Promise.all([
      w.call('POST', '/vendors', { ...base, businessName: name }),
      w.call('POST', '/vendors', { ...w.vendor(), businessName: ` ${name} ` }),
    ]);
    assert.equal([a, b].filter((r) => r.status === 201).length, 1);
    const winner = [a, b].find((r) => r.status === 201)!;
    assert.ok(winner.body.data.vendor.slug);
    const slug = winner.body.data.vendor.slug;
    assert.equal(
      (await w.call('PATCH', `/vendors/${winner.body.data.vendor.id}`, { businessName: `Renamed ${randomUUID()}` })).body.data.slug,
      slug,
    );
  });
  it('eligible-owner search pages past 25 customers and excludes blocked or linked candidates', async () => {
    const marker = `picker-${randomUUID()}`;
    const users = await User.bulkCreate(
      Array.from({ length: 31 }, (_, i) => ({
        name: `${marker} ${i}`,
        email: `${marker}-${i}@example.invalid`,
        roleId: w.customerRole.id,
        status: i === 30 ? 'BLOCKED' : 'ACTIVE',
        emailVerified: true,
      })) as never[],
    );
    const first = await w.call('GET', `/users/vendor-owner-candidates?search=${marker}&page=1&limit=25`);
    const second = await w.call('GET', `/users/vendor-owner-candidates?search=${marker}&page=2&limit=25`);
    assert.equal(first.status, 200);
    assert.equal(first.body.data.length, 25);
    assert.equal(second.body.data.length, 5);
    assert.equal(new Set([...first.body.data, ...second.body.data].map((row: { id: string }) => row.id)).size, 30);
    assert.equal((await w.call('GET', `/users/vendor-owner-candidates?id=${users[30]!.id}`)).body.data.length, 0);
    assert.equal((await w.call('GET', '/users/vendor-owner-candidates', undefined, w.tokenFor(users[0]!))).status, 403);
  });
});
