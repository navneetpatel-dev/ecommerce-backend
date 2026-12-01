import assert from 'node:assert/strict';
import { before, afterEach, describe, it, mock } from 'node:test';
import { randomUUID } from 'node:crypto';
import { sequelize, Role, User, Vendor, Category, Address } from '@database/models';
import { createVendorStoreByAdmin } from '../vendorsAdminCreate';
import { createUserByAdmin } from '@modules/users/usersAdminCreate';
import { notificationsService } from '@modules/notifications/notifications.service';
import { SKIP_ON_DEV_DB } from '../../../testHelpers/catalogFixtures';
let customerRole: Role;
let admin: User;
let category: Category;
const bank = { bankName: 'Test Bank', accountHolderName: 'Fixture', accountNumber: '123456789', ifscCode: 'TEST0000001' };
async function customer() {
  return User.create({
    email: `owner-${randomUUID()}@example.invalid`,
    name: 'Fixture',
    roleId: customerRole.id,
    status: 'ACTIVE',
    emailVerified: true,
    passwordHash: null,
  } as never);
}
describe('creation ownership and restore database invariants', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    await sequelize.authenticate();
    [customerRole] = await Role.findOrCreate({ where: { name: 'CUSTOMER' } });
    await Role.findOrCreate({ where: { name: 'VENDOR_OWNER' } });
    const [adminRole] = await Role.findOrCreate({ where: { name: 'SUPER_ADMIN' } });
    admin = await User.create({
      email: `actor-${randomUUID()}@example.invalid`,
      name: 'Admin fixture',
      roleId: adminRole.id,
      status: 'ACTIVE',
      emailVerified: true,
    } as never);
    category = await Category.create({
      name: `Fixture ${randomUUID()}`,
      slug: `fixture-${randomUUID()}`,
      status: 'ACTIVE',
      parentId: null,
    } as never);
  });
  afterEach(() => mock.restoreAll());
  it('different store requests for one customer create one store and one owner link', async () => {
    mock.method(notificationsService, 'sendVendorApplicationReceived', async () => null as never);
    const owner = await customer();
    const prefix = `Race ${randomUUID()}`;
    const input = {
      ownerMode: 'EXISTING_USER' as const,
      existingUserId: owner.id,
      entityType: 'SOLE_PROPRIETORSHIP' as const,
      categoryIds: [category.id],
      bankDetails: bank,
    };
    const results = await Promise.allSettled([
      createVendorStoreByAdmin(admin.id, { ...input, businessName: `${prefix} first` }),
      createVendorStoreByAdmin(admin.id, { ...input, businessName: `${prefix} second` }),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
    const rows = await Vendor.findAll({ where: { businessName: [`${prefix} first`, `${prefix} second`] } });
    assert.equal(rows.length, 1);
    await owner.reload();
    assert.equal(owner.vendorId, rows[0]!.id);
  });
  it('restoration replaces the default atomically while retaining prior addresses', async () => {
    mock.method(notificationsService, 'sendAdminUserInvite', async () => null as never);
    const user = await customer();
    await Address.create({
      userId: user.id,
      line1: 'Old road',
      city: 'Mumbai',
      state: 'Maharashtra',
      country: 'India',
      pincode: '400001',
      isDefault: true,
    } as never);
    await user.destroy();
    await createUserByAdmin(admin.id, {
      name: 'Restored fixture',
      email: user.email,
      onboardingMode: 'INVITE',
      restoreIfDeleted: true,
      emailVerified: false,
      emailMarketingConsent: false,
      initialAddress: { line1: 'New road', city: 'Mumbai', state: 'Maharashtra', country: 'India', pincode: '400002', isDefault: true },
    });
    const rows = await Address.findAll({ where: { userId: user.id } });
    assert.equal(rows.length, 2);
    assert.equal(rows.filter((row) => row.isDefault).length, 1);
    assert.equal(rows.find((row) => row.isDefault)!.line1, 'New road');
  });
  it('an archived category cannot be acquired', async () => {
    const owner = await customer();
    const archived = await Category.create({
      name: `Archived fixture ${randomUUID()}`,
      slug: `archive-${randomUUID()}`,
      status: 'ARCHIVED',
    } as never);
    await assert.rejects(() =>
      createVendorStoreByAdmin(admin.id, {
        ownerMode: 'EXISTING_USER',
        existingUserId: owner.id,
        businessName: `Unavailable ${randomUUID()}`,
        entityType: 'SOLE_PROPRIETORSHIP',
        categoryIds: [archived.id],
        bankDetails: bank,
      }),
    );
    await owner.reload();
    assert.equal(owner.vendorId, null);
  });
});
