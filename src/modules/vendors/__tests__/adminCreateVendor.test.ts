import { NotificationLog } from '@database/models/notificationLog.model';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { sequelize } from '@database/models';
import { Role } from '@database/models/role.model';
import { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { Category } from '@database/models/category.model';
import { VendorCategory } from '@database/models/vendorCategory.model';
import { DocumentRequirement } from '@database/models/documentRequirement.model';
import { VendorDocument } from '@database/models/vendorDocument.model';
import { AuditLog } from '@database/models/auditLog.model';
import { notificationsService } from '@modules/notifications/notifications.service';
import { ValidationError } from '@core/errors/ValidationError';
import { ROLES, USER_STATUS, VENDOR_ENTITY_TYPE, VENDOR_STATUS } from '@core/constants/statuses';
import { AdminCreateVendorSchema } from '../vendors.dto';
import { vendorsRepository } from '../vendors.repository';
import { createVendorStoreByAdmin } from '../vendorsAdminCreate';

const VALID_BANK = {
  bankName: 'HDFC Bank',
  accountHolderName: 'Aarav Mehta',
  accountNumber: '123456789012',
  ifscCode: 'HDFC0001234',
};

const CAT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';

describe('AdminCreateVendor', () => {
  beforeEach(() => {
    mock.method(NotificationLog, 'create', async (values: Record<string, unknown>) => values as unknown as NotificationLog);
  });
  afterEach(() => {
    mock.restoreAll();
  });

  it('validates ownerMode requirements in AdminCreateVendorSchema', () => {
    const missingExisting = AdminCreateVendorSchema.safeParse({
      ownerMode: 'EXISTING_USER',
      businessName: 'Test Store',
      entityType: VENDOR_ENTITY_TYPE.SOLE_PROPRIETORSHIP,
      categoryIds: [CAT_ID],
      bankDetails: VALID_BANK,
    });
    assert.equal(missingExisting.success, false);

    const validExisting = AdminCreateVendorSchema.safeParse({
      ownerMode: 'EXISTING_USER',
      existingUserId: USER_ID,
      businessName: 'Test Store',
      entityType: VENDOR_ENTITY_TYPE.SOLE_PROPRIETORSHIP,
      categoryIds: [CAT_ID],
      bankDetails: VALID_BANK,
    });
    assert.equal(validExisting.success, true);
  });

  it('links EXISTING_USER customer, sets createdBy, and logs VENDOR_CREATED_ON_BEHALF', async () => {
    mock.method(sequelize, 'transaction', async (cb: (t: unknown) => Promise<unknown>) =>
      cb({ LOCK: { UPDATE: 'UPDATE' }, afterCommit: (callback: () => void) => callback() }),
    );
    mock.method(vendorsRepository, 'findBySlug', async () => null);
    mock.method(Category, 'findAll', async () => [{ id: CAT_ID, parentId: null, status: 'ACTIVE' }] as unknown as Category[]);
    mock.method(Category, 'findByPk', async () => ({ id: CAT_ID, parentId: null }) as unknown as Category);
    mock.method(sequelize, 'query', async () => []);
    mock.method(Role, 'findOne', async () => ({ id: 'role-owner', name: ROLES.VENDOR_OWNER }) as unknown as Role);

    let vendorCreatePayload: Record<string, unknown> | undefined;
    mock.method(vendorsRepository, 'create', async (values: Record<string, unknown>) => {
      vendorCreatePayload = values;
      return {
        id: 'vendor-999',
        businessName: values.businessName,
        slug: values.slug,
        entityType: values.entityType,
        status: values.status,
      } as never;
    });
    mock.method(
      Vendor,
      'findByPk',
      async () =>
        ({
          id: 'vendor-999',
          entityType: VENDOR_ENTITY_TYPE.SOLE_PROPRIETORSHIP,
          kycVerified: false,
          update: async () => undefined,
        }) as never,
    );
    mock.method(
      vendorsRepository,
      'findById',
      async () =>
        ({
          id: 'vendor-999',
          entityType: VENDOR_ENTITY_TYPE.SOLE_PROPRIETORSHIP,
          kycVerified: false,
          update: async () => undefined,
        }) as never,
    );
    mock.method(vendorsRepository, 'update', async () => [1] as never);
    mock.method(VendorCategory, 'destroy', async () => 0);
    mock.method(VendorCategory, 'bulkCreate', async () => []);

    let userUpdated: Record<string, unknown> | undefined;
    mock.method(
      User,
      'findByPk',
      async () =>
        ({
          id: USER_ID,
          email: 'aarav@example.com',
          name: 'Aarav Mehta',
          status: USER_STATUS.ACTIVE,
          vendorId: null,
          role: { name: ROLES.CUSTOMER },
          update: async (vals: Record<string, unknown>) => {
            userUpdated = vals;
          },
        }) as unknown as User,
    );

    const audits: Array<Record<string, unknown>> = [];
    mock.method(AuditLog, 'create', async (values: Record<string, unknown>) => {
      audits.push(values);
      return values as unknown as AuditLog;
    });
    mock.method(DocumentRequirement, 'findAll', async () => []);
    mock.method(VendorDocument, 'findAll', async () => []);
    mock.method(notificationsService, 'sendVendorApplicationReceived', async () => null as never);

    const res = await createVendorStoreByAdmin('admin-1', {
      ownerMode: 'EXISTING_USER',
      existingUserId: USER_ID,
      businessName: 'Craft Studio',
      entityType: VENDOR_ENTITY_TYPE.SOLE_PROPRIETORSHIP,
      categoryIds: [CAT_ID],
      bankDetails: VALID_BANK,
    });

    assert.equal(res.vendorId, 'vendor-999');
    assert.equal(vendorCreatePayload?.status, VENDOR_STATUS.PENDING);
    assert.equal(vendorCreatePayload?.kycVerified, false);
    assert.equal(vendorCreatePayload?.createdBy, 'admin-1');
    assert.equal(userUpdated?.vendorId, 'vendor-999');
    assert.equal(userUpdated?.roleId, 'role-owner');
    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.action, 'VENDOR_CREATED_ON_BEHALF');
    assert.equal((audits[0]?.metadata as Record<string, unknown>)?.vendorId, 'vendor-999');
    assert.equal((audits[0]?.metadata as Record<string, unknown>)?.onBehalfOfVendor, true);
  });

  it('rejects linking a SUPER_ADMIN or already-linked user', async () => {
    mock.method(sequelize, 'transaction', async (cb: (t: unknown) => Promise<unknown>) =>
      cb({ LOCK: { UPDATE: 'UPDATE' }, afterCommit: (callback: () => void) => callback() }),
    );
    mock.method(vendorsRepository, 'findBySlug', async () => null);
    mock.method(Category, 'findAll', async () => [{ id: CAT_ID, parentId: null, status: 'ACTIVE' }] as unknown as Category[]);
    mock.method(Category, 'findByPk', async () => ({ id: CAT_ID, parentId: null }) as unknown as Category);
    mock.method(sequelize, 'query', async () => []);
    mock.method(Role, 'findOne', async () => ({ id: 'role-owner', name: ROLES.VENDOR_OWNER }) as unknown as Role);
    mock.method(vendorsRepository, 'create', async () => ({ id: 'vendor-999' }) as never);
    mock.method(VendorCategory, 'destroy', async () => 0);
    mock.method(VendorCategory, 'bulkCreate', async () => []);
    mock.method(
      User,
      'findByPk',
      async () =>
        ({
          id: USER_ID,
          status: USER_STATUS.ACTIVE,
          vendorId: null,
          role: { name: ROLES.SUPER_ADMIN },
        }) as unknown as User,
    );

    await assert.rejects(
      () =>
        createVendorStoreByAdmin('admin-1', {
          ownerMode: 'EXISTING_USER',
          existingUserId: USER_ID,
          businessName: 'Craft Studio',
          entityType: VENDOR_ENTITY_TYPE.SOLE_PROPRIETORSHIP,
          categoryIds: [CAT_ID],
          bankDetails: VALID_BANK,
        }),
      (err: unknown) => err instanceof ValidationError,
    );
  });
});
