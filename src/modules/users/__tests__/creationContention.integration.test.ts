import bcrypt from 'bcrypt';
import { authRepository } from '@modules/auth/auth.repository';
import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it, mock } from 'node:test';
import { randomUUID } from 'node:crypto';
import { sequelize, User, Vendor, Role, Address, AuditLog, Category, NotificationLog } from '@database/models';
import { creationWorld, type CreationWorld } from '../../../testHelpers/creationWorld';
import { SKIP_ON_DEV_DB } from '../../../testHelpers/catalogFixtures';
import { assertCategoriesExist } from '@modules/vendors/vendorCategoryHelpers';
let w: CreationWorld;
async function customer() {
  const reply = await w.call('POST', '/users', {
    ...w.user(),
    onboardingMode: 'PASSWORD',
    password: 'FixturePassword123!',
    emailVerified: true,
    mustChangePassword: false,
  });
  assert.equal(reply.status, 201);
  return (await User.findByPk(reply.body.data.id))!;
}
describe('creation contention and restoration edge contracts', { skip: SKIP_ON_DEV_DB }, () => {
  afterEach(() => mock.restoreAll());
  before(async () => {
    w = await creationWorld();
  });
  after(async () => w?.close());
  it('different operation keys racing for the same email create one customer and expose a correctable email error', async () => {
    const input = w.user();
    const replies = await Promise.all([
      w.call('POST', '/users', input, undefined, { 'idempotency-key': randomUUID() }),
      w.call('POST', '/users', input, undefined, { 'idempotency-key': randomUUID() }),
    ]);
    assert.equal(replies.filter((r) => r.status === 201).length, 1);
    const conflict = replies.find((r) => r.status === 422)!;
    assert.ok(conflict?.body.error.details.fieldErrors.email);
    assert.equal(await User.count({ where: { email: input.email }, paranoid: false }), 1);
  });
  it('normal concurrent address writes serialize to one active default', async () => {
    const user = await customer();
    const token = w.tokenFor(user);
    const input = { line1: 'Fixture Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400001', isDefault: true };
    const replies = await Promise.all([
      w.call('POST', '/users/addresses', input, token),
      w.call('POST', '/users/addresses', { ...input, line1: 'Other Road' }, token),
    ]);
    assert.ok(replies.every((r) => r.status === 201));
    assert.equal(await Address.count({ where: { userId: user.id, isDefault: true } }), 1);
    assert.equal(await Address.count({ where: { userId: user.id } }), 2);
  });
  it('restoring without a new address retains the previous default', async () => {
    const user = await customer();
    const address = await Address.create({
      userId: user.id,
      line1: 'Retained',
      city: 'Mumbai',
      state: 'Maharashtra',
      country: 'India',
      pincode: '400001',
      isDefault: true,
    } as never);
    await user.destroy();
    const reply = await w.call('POST', '/users', {
      name: user.name,
      email: user.email,
      onboardingMode: 'PASSWORD',
      password: 'ChangedFixture123!',
      emailVerified: true,
      mustChangePassword: false,
      restoreIfDeleted: true,
    });
    assert.equal(reply.status, 201);
    assert.equal(reply.body.data.id, user.id);
    assert.equal((await Address.findByPk(address.id))?.isDefault, true);
    assert.equal(await Address.count({ where: { userId: user.id, isDefault: true } }), 1);
  });
  it('a linked owner restore retains its vendor role, store and accurate audit metadata while invalidating old sessions', async () => {
    const created = await w.call('POST', '/vendors', w.vendor());
    assert.equal(created.status, 201);
    const id = created.body.data.vendor.owner.id;
    const owner = (await User.findByPk(id))!;
    const old = w.tokenFor(owner);
    const vendorId = owner.vendorId;
    await owner.destroy();
    const reply = await w.call('POST', '/users', {
      name: owner.name,
      email: owner.email,
      onboardingMode: 'INVITE',
      restoreIfDeleted: true,
    });
    assert.equal(reply.status, 201);
    assert.equal(reply.body.data.role, 'VENDOR_OWNER');
    assert.equal(reply.body.data.vendorId, vendorId);
    assert.equal((await w.call('GET', '/auth/me', undefined, old)).status, 401);
    const audit = await AuditLog.findOne({ where: { entityId: id, action: 'USER_RESTORED_BY_ADMIN' } });
    assert.equal((audit?.metadata as { role: string }).role, 'VENDOR_OWNER');
  });
  it('an expired replay key retains its receipt and cannot silently create another resource', async () => {
    const key = randomUUID();
    const input = w.user();
    const first = await w.call('POST', '/users', input, undefined, { 'idempotency-key': key });
    assert.equal(first.status, 201);
    await sequelize.query(`UPDATE admin_creation_operations SET "expiresAt"=NOW()-INTERVAL '1 second' WHERE key=:key`, {
      replacements: { key },
    });
    const replay = await w.call('POST', '/users', input, undefined, { 'idempotency-key': key });
    assert.equal(replay.status, 409);
    assert.equal(replay.body.error.code, 'CREATION_OPERATION_EXPIRED');
    const status = await w.call('GET', `/users/creation-operations/${key}`);
    assert.equal(status.body.data.receipt.resourceId, first.body.data.id);
    assert.equal(await User.count({ where: { email: input.email } }), 1);
  });
  it('current permission is required for a completed operation, not merely permission when the token was issued', async () => {
    const input = w.user();
    const key = randomUUID();
    const token = w.tokenFor(w.other);
    assert.equal((await w.call('POST', '/users', input, token, { 'idempotency-key': key })).status, 201);
    const oldRole = w.other.roleId;
    await w.other.update({ roleId: w.customerRole.id });
    try {
      assert.equal((await w.call('GET', `/users/creation-operations/${key}`, undefined, token)).status, 403);
      assert.equal((await w.call('POST', '/users', input, token, { 'idempotency-key': key })).status, 403);
    } finally {
      await w.other.update({ roleId: oldRole });
    }
  });
  it('a category archive waits for creation eligibility locks and the next creation rejects it', async () => {
    const category = await Category.create({ name: `Contended ${randomUUID()}`, slug: randomUUID(), status: 'ACTIVE' } as never);
    const transaction = await sequelize.transaction();
    await assertCategoriesExist([category.id], transaction);
    let archived = false;
    const change = Category.update({ status: 'ARCHIVED' }, { where: { id: category.id } }).then(() => {
      archived = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(archived, false);
    await transaction.commit();
    await change;
    assert.equal(archived, true);
    await assert.rejects(() => assertCategoriesExist([category.id]));
  });
  it('bounded owner lock contention returns a typed retry and the same key can finish after rollback', async () => {
    const user = await customer();
    const transaction = await sequelize.transaction();
    await User.findByPk(user.id, { transaction, lock: transaction.LOCK.UPDATE });
    const key = randomUUID();
    const input = { ...w.vendor(), ownerMode: 'EXISTING_USER', owner: undefined, existingUserId: user.id };
    let reply;
    try {
      reply = await w.call('POST', '/vendors', input, undefined, { 'idempotency-key': key });
    } finally {
      await transaction.rollback();
    }
    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.code, 'CREATION_IN_PROGRESS');
    assert.equal(await Vendor.count({ where: { businessName: input.businessName } }), 0);
    assert.equal((await w.call('POST', '/vendors', input, undefined, { 'idempotency-key': key })).status, 201);
  });
  it('normal self-restoration commits one verification intent and clears an obsolete forced-password flag', async () => {
    const user = await customer();
    await user.update({ mustChangePassword: true });
    await user.destroy();
    const reply = await w.call('POST', '/auth/register', { name: user.name, email: user.email, password: 'SelfChosenPassword123!' }, null);
    assert.equal(reply.status, 201);
    await user.reload({ paranoid: false });
    assert.equal(user.deletedAt, null);
    assert.equal(user.mustChangePassword, false);
    assert.equal(user.emailVerified, false);
    assert.equal(user.emailVerificationVersion, 1);
    assert.equal(await NotificationLog.count({ where: { userId: user.id, type: 'EMAIL_VERIFICATION' } }), 1);
  });
  it('normal self-restoration cannot revive an old administrative role', async () => {
    const [role] = await Role.findOrCreate({ where: { name: 'SUPER_ADMIN' } });
    const user = await User.create({
      name: 'Deleted privileged fixture',
      email: `privileged-${randomUUID()}@example.invalid`,
      roleId: role.id,
      status: 'ACTIVE',
      emailVerified: true,
    } as never);
    const old = w.tokenFor(user);
    await user.destroy();
    assert.equal(
      (await w.call('POST', '/auth/register', { name: user.name, email: user.email, password: 'SelfChosenPassword123!' }, null)).status,
      201,
    );
    await user.reload();
    assert.equal(user.roleId, w.customerRole.id);
    assert.equal((await w.call('GET', '/auth/me', undefined, old)).status, 401);
  });
  it('an intent failure rolls normal self-restoration back instead of reporting failure after commit', async () => {
    const user = await customer();
    await user.destroy();
    const oldVersion = user.credentialVersion;
    mock.method(NotificationLog, 'create', async () => {
      throw new Error('Injected intent failure');
    });
    const result = await w.call('POST', '/auth/register', { name: user.name, email: user.email, password: 'SelfChosenPassword123!' }, null);
    assert.equal(result.status, 500);
    const unchanged = (await User.findByPk(user.id, { paranoid: false }))!;
    assert.ok(unchanged.deletedAt);
    assert.equal(unchanged.credentialVersion, oldVersion);
  });
  it('a deleted store association is refused consistently by both restoration paths', async () => {
    const created = await w.call('POST', '/vendors', w.vendor());
    const owner = (await User.findByPk(created.body.data.vendor.owner.id))!;
    await owner.destroy();
    await Vendor.destroy({ where: { id: owner.vendorId! } });
    const details = { name: owner.name, email: owner.email };
    assert.equal((await w.call('POST', '/auth/register', { ...details, password: 'SelfChosenPassword123!' }, null)).status, 422);
    assert.equal((await w.call('POST', '/users', { ...details, onboardingMode: 'INVITE', restoreIfDeleted: true })).status, 422);
    assert.equal(await User.findByPk(owner.id), null);
  });
  it('password completion remains successful if replacement-session issuance fails after commit', async () => {
    const user = await customer();
    await user.update({ mustChangePassword: true });
    const old = w.tokenFor(user);
    mock.method(authRepository, 'createRefreshToken', async () => {
      throw new Error('Injected session failure');
    });
    const reply = await w.call(
      'POST',
      '/auth/change-password',
      { currentPassword: 'FixturePassword123!', newPassword: 'CompletedPassword123!' },
      old,
    );
    assert.equal(reply.status, 200);
    assert.equal(reply.body.data.signInRequired, true);
    assert.equal(reply.body.data.session, null);
    assert.match(reply.headers.get('set-cookie')!, /Path=\/api\/auth/);
    await user.reload();
    assert.equal(user.mustChangePassword, false);
    assert.equal(await bcrypt.compare('CompletedPassword123!', user.passwordHash!), true);
    assert.equal((await w.call('GET', '/auth/me', undefined, old)).status, 401);
  });
  it('public recovery replies do not reveal an account when persisting an intent fails', async () => {
    const user = await customer();
    await user.update({ emailVerified: false });
    mock.method(NotificationLog, 'create', async () => {
      throw new Error('Injected public intent failure');
    });
    for (const route of ['/auth/forgot-password', '/auth/verify-email/resend']) {
      const known = await w.call('POST', route, { email: user.email }, null);
      const unknown = await w.call('POST', route, { email: `unknown-${randomUUID()}@example.invalid` }, null);
      assert.equal(known.status, 200);
      assert.equal(unknown.status, 200);
      assert.deepEqual(known.body, unknown.body);
    }
  });
  it('restoration preserves omitted contact/preferences and honors explicit API changes', async () => {
    const user = await customer();
    await user.update({ phone: '9876543210', emailMarketingConsent: true });
    await user.destroy();
    const input = { name: user.name, email: user.email, onboardingMode: 'INVITE', restoreIfDeleted: true };
    const first = await w.call('POST', '/users', input);
    assert.equal(first.status, 201);
    assert.equal(first.body.data.phone, '9876543210');
    assert.equal(first.body.data.emailMarketingConsent, true);
    await user.reload();
    await user.destroy();
    const second = await w.call('POST', '/users', { ...input, phone: null, emailMarketingConsent: false });
    assert.equal(second.status, 201);
    assert.equal(second.body.data.phone, null);
    assert.equal(second.body.data.emailMarketingConsent, false);
  });
});
