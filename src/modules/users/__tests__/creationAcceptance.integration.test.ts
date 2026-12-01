import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import { User, Vendor, Role, Category, VendorCategory, DocumentRequirement, NotificationLog } from '@database/models';
import { creationWorld, type CreationWorld } from '../../../testHelpers/creationWorld';
import { SKIP_ON_DEV_DB } from '../../../testHelpers/catalogFixtures';
let w: CreationWorld;
const password = 'AcceptancePassword123!';
describe('remaining super admin creation combinations', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    w = await creationWorld();
  });
  after(async () => w?.close());
  it('U12: restore checked on a new email reports CREATED', async () => {
    const reply = await w.call('POST', '/users', { ...w.user(), restoreIfDeleted: true });
    assert.equal(reply.status, 201);
    assert.equal(reply.body.data.creation.outcome, 'CREATED');
    assert.equal(reply.body.data.role, 'CUSTOMER');
  });
  for (const verified of [false, true])
    it(`V02/V03: new PASSWORD owner verified=${verified}`, async () => {
      const base = w.vendor();
      const reply = await w.call('POST', '/vendors', {
        ...base,
        owner: { ...base.owner, onboardingMode: 'PASSWORD', password, emailVerified: verified, mustChangePassword: true },
      });
      assert.equal(reply.status, 201);
      const owner = (await User.findByPk(reply.body.data.vendor.owner.id, { include: [{ model: Role, as: 'role' }] }))!;
      assert.equal(owner.role?.name, 'VENDOR_OWNER');
      assert.equal(owner.emailVerified, verified);
      assert.equal(owner.mustChangePassword, true);
      assert.equal(await bcrypt.compare(password, owner.passwordHash!), true);
      assert.equal(owner.createdBy, w.actor.id);
      assert.equal(reply.body.data.vendor.status, 'PENDING');
      const logs = await NotificationLog.findAll({ where: { userId: owner.id } });
      assert.ok(logs.some((log) => log.type === (verified ? 'WELCOME' : 'EMAIL_VERIFICATION')));
      assert.ok(logs.some((log) => log.type === 'VENDOR_APPLICATION_RECEIVED'));
    });
  for (const kind of ['blocked', 'deleted', 'admin'] as const)
    it(`V05: refuses ${kind} existing owners without an orphan store`, async () => {
      const user =
        kind === 'admin'
          ? w.actor
          : await User.create({
              name: 'Ineligible fixture',
              email: `ineligible-${randomUUID()}@example.invalid`,
              roleId: w.customerRole.id,
              status: kind === 'blocked' ? 'BLOCKED' : 'ACTIVE',
              emailVerified: true,
            } as never);
      if (kind === 'deleted') await user.destroy();
      const input = { ...w.vendor(), ownerMode: 'EXISTING_USER', owner: undefined, existingUserId: user.id };
      const reply = await w.call('POST', '/vendors', input);
      assert.equal(reply.status, 422);
      assert.equal(await Vendor.count({ where: { businessName: input.businessName } }), 0);
    });
  it('V06/V09: a deep selected category is linked once and inherits parent KYC without selecting its parents', async () => {
    const root = await Category.create({ name: `Parent ${randomUUID()}`, slug: randomUUID(), status: 'ACTIVE' } as never);
    const child = await Category.create({
      name: `Child ${randomUUID()}`,
      slug: randomUUID(),
      status: 'ACTIVE',
      parentId: root.id,
    } as never);
    const leaf = await Category.create({ name: `Leaf ${randomUUID()}`, slug: randomUUID(), status: 'ACTIVE', parentId: child.id } as never);
    await DocumentRequirement.create({ entityType: null, categoryId: root.id, documentType: 'FSSAI_LICENSE', isMandatory: true } as never);
    const reply = await w.call('POST', '/vendors', { ...w.vendor(), categoryIds: [leaf.id, leaf.id] });
    assert.equal(reply.status, 201);
    assert.deepEqual(reply.body.data.vendor.categoryIds, [leaf.id]);
    const links = await VendorCategory.findAll({ where: { vendorId: reply.body.data.vendor.id } });
    assert.deepEqual(
      links.map((link) => link.categoryId),
      [leaf.id],
    );
    assert.ok(reply.body.data.requiredDocumentTypes.includes('FSSAI_LICENSE'));
  });
  for (const rate of [0, 100, null])
    it(`V12: preserves commission=${rate}, payout preference and COD=false`, async () => {
      const reply = await w.call('POST', '/vendors', {
        ...w.vendor(),
        commissionRate: rate,
        codEnabled: false,
        payoutFrequency: 'MONTHLY',
      });
      assert.equal(reply.status, 201);
      const vendor = (await Vendor.findByPk(reply.body.data.vendor.id))!;
      assert.equal(vendor.commissionRate === null ? null : Number(vendor.commissionRate), rate);
      assert.equal(vendor.codEnabled, false);
      assert.equal(vendor.payoutFrequency, 'MONTHLY');
    });
  it('V13: PAN/bank mismatch remains a soft warning', async () => {
    const reply = await w.call('POST', '/vendors', { ...w.vendor(), panHolderName: 'PAN fixture', bankAccountHolderName: 'Bank fixture' });
    assert.equal(reply.status, 201);
    assert.equal(reply.body.data.nameMismatchWarning, true);
    assert.equal(reply.body.data.vendor.status, 'PENDING');
  });
  for (const patch of [{ gstNumber: 'INVALID' }, { pincode: '000000' }, { state: 'X' }, { commissionRate: 0.001 }])
    it(`V07/V11/V12: refuses invalid ${Object.keys(patch)[0]} before owner creation`, async () => {
      const input = { ...w.vendor(), ...patch };
      const reply = await w.call('POST', '/vendors', input);
      assert.equal(reply.status, 422);
      assert.equal(await User.count({ where: { email: input.owner.email }, paranoid: false }), 0);
    });
});
