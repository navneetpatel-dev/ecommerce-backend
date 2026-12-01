import { NotificationLog } from '@database/models/notificationLog.model';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { sequelize } from '@database/models';
import { Role } from '@database/models/role.model';
import { User } from '@database/models/user.model';
import { Address } from '@database/models/address.model';
import { authRepository } from '@modules/auth/auth.repository';
import { assertResetTokenCurrent, readPasswordResetToken, signPasswordResetToken } from '@modules/auth/passwordResetToken';
import { notificationsService } from '@modules/notifications/notifications.service';
import { AuditLog } from '@database/models/auditLog.model';
import { AppError } from '@core/errors/AppError';
import { ValidationError } from '@core/errors/ValidationError';
import { ROLES, USER_STATUS } from '@core/constants/statuses';
import { AdminCreateUserSchema } from '../users.dto';
import { usersRepository } from '../users.repository';
import { createUserByAdmin, revokeUserInviteByAdmin } from '../usersAdminCreate';

describe('AdminCreateUser', () => {
  beforeEach(() => {
    mock.method(NotificationLog, 'create', async (values: Record<string, unknown>) => values as unknown as NotificationLog);
  });
  afterEach(() => {
    mock.restoreAll();
  });

  it('validates INVITE mode without password and rejects PASSWORD mode without password', () => {
    const inviteParsed = AdminCreateUserSchema.safeParse({
      name: 'Priya Sharma',
      email: 'priya@example.com',
      onboardingMode: 'INVITE',
    });
    assert.equal(inviteParsed.success, true);

    const passwordMissing = AdminCreateUserSchema.safeParse({
      name: 'Priya Sharma',
      email: 'priya@example.com',
      onboardingMode: 'PASSWORD',
    });
    assert.equal(passwordMissing.success, false);
  });

  it('creates CUSTOMER user in INVITE mode with createdBy, audit log, and invite email', async () => {
    mock.method(authRepository, 'findByEmailIncludingDeleted', async () => null);
    mock.method(Role, 'findOne', async () => ({ id: 'role-customer', name: ROLES.CUSTOMER }) as unknown as Role);
    mock.method(sequelize, 'transaction', async (cb: (t: unknown) => Promise<unknown>) =>
      cb({ LOCK: { UPDATE: 'UPDATE' }, afterCommit: (callback: () => void) => callback() }),
    );

    let createdPayload: Record<string, unknown> | undefined;
    mock.method(User, 'create', async (values: Record<string, unknown>) => {
      createdPayload = values;
      return { id: 'user-123', email: values.email, name: values.name } as unknown as User;
    });

    let auditPayload: Record<string, unknown> | undefined;
    mock.method(AuditLog, 'create', async (values: Record<string, unknown>) => {
      auditPayload = values;
      return values as unknown as AuditLog;
    });

    let invitedUserId: string | undefined;
    mock.method(NotificationLog, 'create', async (values: Record<string, unknown>) => {
      invitedUserId = String(values.userId);
      return values as unknown as NotificationLog;
    });
    mock.method(notificationsService, 'sendAdminUserInvite', async (userId: string) => {
      invitedUserId = userId;
      return null as never;
    });

    const userId = await createUserByAdmin('admin-1', {
      name: 'Priya Sharma',
      email: 'priya@example.com',
      onboardingMode: 'INVITE',
      emailVerified: false,
      restoreIfDeleted: false,
      emailMarketingConsent: false,
    });

    assert.equal(userId, 'user-123');
    assert.equal(createdPayload?.createdBy, 'admin-1');
    assert.equal(createdPayload?.updatedBy, 'admin-1');
    assert.equal(createdPayload?.passwordHash, null);
    assert.equal(createdPayload?.emailVerified, false);
    assert.equal(createdPayload?.status, USER_STATUS.ACTIVE);
    assert.equal(auditPayload?.action, 'USER_CREATED_BY_ADMIN');
    assert.equal(auditPayload?.actorId, 'admin-1');
    assert.equal(auditPayload?.entityId, 'user-123');
    assert.equal(invitedUserId, 'user-123');
  });

  it('rejects duplicate active email', async () => {
    mock.method(
      authRepository,
      'findByEmailIncludingDeleted',
      async () =>
        ({
          id: 'existing-1',
          deletedAt: null,
        }) as unknown as User,
    );

    await assert.rejects(
      () =>
        createUserByAdmin('admin-1', {
          name: 'Dup',
          email: 'dup@example.com',
          onboardingMode: 'INVITE',
          emailVerified: false,
          restoreIfDeleted: false,
          emailMarketingConsent: false,
        }),
      (err: unknown) => err instanceof ValidationError,
    );
  });

  it('throws DELETED_ACCOUNT_EXISTS for soft-deleted user unless restoreIfDeleted is true, and creates initialAddress', async () => {
    mock.method(
      authRepository,
      'findByEmailIncludingDeleted',
      async () =>
        ({
          id: 'deleted-1',
          email: 'deleted@example.com',
          status: USER_STATUS.ACTIVE,
          vendorId: null,
          deletedAt: new Date(),
          restore: async () => undefined,
          update: async () => undefined,
        }) as unknown as User,
    );

    await assert.rejects(
      () =>
        createUserByAdmin('admin-1', {
          name: 'Restored',
          email: 'deleted@example.com',
          onboardingMode: 'INVITE',
          emailVerified: false,
          restoreIfDeleted: false,
          emailMarketingConsent: false,
        }),
      (err: unknown) => err instanceof AppError && err.code === 'DELETED_ACCOUNT_EXISTS',
    );

    mock.method(Role, 'findOne', async () => ({ id: 'role-customer', name: ROLES.CUSTOMER }) as unknown as Role);
    mock.method(sequelize, 'transaction', async (cb: (t: unknown) => Promise<unknown>) =>
      cb({ LOCK: { UPDATE: 'UPDATE' }, afterCommit: (callback: () => void) => callback() }),
    );
    mock.method(authRepository, 'deleteRefreshTokensByUser', async () => undefined);
    mock.method(Address, 'update', async () => [1] as never);
    let createdAddr: Record<string, unknown> | undefined;
    mock.method(Address, 'create', async (vals: Record<string, unknown>) => {
      createdAddr = vals;
      return vals as unknown as Address;
    });
    let auditAction: string | undefined;
    mock.method(AuditLog, 'create', async (vals: Record<string, unknown>) => {
      auditAction = String(vals.action);
      return vals as unknown as AuditLog;
    });
    mock.method(notificationsService, 'sendAdminUserInvite', async () => null as never);

    const restoredId = await createUserByAdmin('admin-1', {
      name: 'Restored',
      email: 'deleted@example.com',
      onboardingMode: 'INVITE',
      emailVerified: false,
      restoreIfDeleted: true,
      initialAddress: {
        line1: '12 MG Road',
        city: 'Mumbai',
        state: 'Maharashtra',
        country: 'India',
        pincode: '400001',
        isDefault: true,
      },
      emailMarketingConsent: false,
    });

    assert.equal(restoredId, 'deleted-1');
    assert.equal(auditAction, 'USER_RESTORED_BY_ADMIN');
    assert.equal(createdAddr?.pincode, '400001');
    assert.equal(createdAddr?.isDefault, true);
  });

  it('invalidates setup token when invite is revoked', async () => {
    mock.method(sequelize, 'transaction', async (cb: (t: unknown) => Promise<unknown>) => cb({ LOCK: { UPDATE: 'UPDATE' } }));
    const token = signPasswordResetToken({ id: 'u-1', passwordHash: null, inviteRevokedAt: null });
    const { fingerprint } = readPasswordResetToken(token);
    assertResetTokenCurrent(fingerprint, null, null);

    let updatedRevokedAt: Date | undefined;
    mock.method(
      User,
      'findByPk',
      async () =>
        ({
          id: 'u-1',
          email: 'u1@example.com',
          passwordHash: null,
          vendorId: null,
          update: async (vals: { inviteRevokedAt: Date }) => {
            updatedRevokedAt = vals.inviteRevokedAt;
          },
        }) as unknown as User,
    );
    mock.method(AuditLog, 'create', async (vals: Record<string, unknown>) => vals as unknown as AuditLog);

    mock.method(NotificationLog, 'update', async () => [1] as never);
    const res = await revokeUserInviteByAdmin('u-1', 'admin-1');
    assert.ok(updatedRevokedAt instanceof Date);
    assert.throws(() => assertResetTokenCurrent(fingerprint, null, res.revokedAt));
  });
});
