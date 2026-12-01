import { restorationRoleId } from '@modules/auth/accountRestoration';
import { stageCreationIntent } from '@modules/notifications/creationIntents';
import { addressesRepository } from './addresses.repository';
import { roleNameOf } from '@utils/userRole';

import { invalidateBlockedUserCache } from '@middleware/auth.middleware';
import bcrypt from 'bcrypt';
import { Op, type Transaction } from 'sequelize';

import { ROLES, USER_STATUS } from '@core/constants/statuses';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { AppError } from '@core/errors/AppError';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { sequelize } from '@database/models';
import { Address } from '@database/models/address.model';
import { NotificationLog } from '@database/models/notificationLog.model';
import { Role } from '@database/models/role.model';
import { User } from '@database/models/user.model';
import { logAudit } from '@modules/audit/audit.service';
import { authRepository } from '@modules/auth/auth.repository';

import type { AdminCreateUserRequest } from './users.dto';

export type UserLastInvite = {
  type: string;
  status: string;
  errorCategory: string | null;
  sentAt: Date | null;
  createdAt: Date;
} | null;

export async function fetchLastInviteForUser(userId: string): Promise<UserLastInvite> {
  const row = await NotificationLog.findOne({
    where: {
      userId,
      type: { [Op.in]: ['ADMIN_USER_INVITE', 'ADMIN_VENDOR_OWNER_INVITE', 'EMAIL_VERIFICATION'] },
    },
    order: [['createdAt', 'DESC']],
    attributes: ['type', 'status', 'sentAt', 'createdAt', 'errorCategory'],
  });
  if (!row) return null;
  return {
    type: row.type,
    status: row.status,
    errorCategory: row.errorCategory ?? null,
    sentAt: row.sentAt ?? null,
    createdAt: row.createdAt,
  };
}

export type AdminCreatedUser = {
  id: string;
  email: string;
  name: string;
  phone: string | null;
  role: string | null;
  status: string | null;
  vendorId: string | null;
  emailVerified: boolean;
  mustChangePassword: boolean;
  hasPassword: boolean;
  emailMarketingConsent: boolean;
  createdBy: string | null;
  createdAt: Date;
  creation: { outcome: 'CREATED' | 'RESTORED'; notification: { id: string; state: string } };
};
export async function createUserByAdminWithOutcome(
  actorId: string,
  data: AdminCreateUserRequest,
  transaction?: Transaction,
): Promise<{ id: string; user: AdminCreatedUser }> {
  const existing = await authRepository.findByEmailIncludingDeleted(data.email);
  if (existing && !existing.deletedAt) {
    throw new ValidationError({ email: [ERROR_MESSAGES.EMAIL_ALREADY_REGISTERED] });
  }
  if (existing && existing.deletedAt) {
    if (existing.status === USER_STATUS.BLOCKED) {
      throw new ValidationError({
        email: ['This email belongs to a blocked account and cannot be restored'],
      });
    }
    if (!data.restoreIfDeleted) {
      throw new AppError(
        'An account with this email was previously deleted. Enable restore to reactivate it.',
        422,
        'DELETED_ACCOUNT_EXISTS',
      );
    }
  }

  const customerRole = await Role.findOne({ where: { name: ROLES.CUSTOMER } });
  if (!customerRole) throw new NotFoundError('Customer role');

  const isPasswordMode = data.onboardingMode === 'PASSWORD';
  const passwordHash = isPasswordMode && data.password ? await bcrypt.hash(data.password, 12) : null;
  const emailVerified = isPasswordMode ? Boolean(data.emailVerified) : false;
  const mustChangePassword = isPasswordMode ? (data.mustChangePassword ?? true) : false;

  const create = async (t: Transaction) => {
    const existing = await authRepository.findByEmailIncludingDeleted(data.email, {
      transaction: t,
      lock: { level: t.LOCK.UPDATE, of: User },
    });
    if (existing && !existing.deletedAt) throw new ValidationError({ email: [ERROR_MESSAGES.EMAIL_ALREADY_REGISTERED] });
    if (existing?.status === USER_STATUS.BLOCKED)
      throw new ValidationError({ email: ['This email belongs to a blocked account and cannot be restored'] });
    if (existing?.deletedAt && !data.restoreIfDeleted)
      throw new AppError('Enable restore to reactivate this previously deleted account.', 422, 'DELETED_ACCOUNT_EXISTS');
    const isRestore = Boolean(existing?.deletedAt);
    const restoredRoleId = existing?.deletedAt ? await restorationRoleId(existing, t) : customerRole.id;
    let user: User;
    if (existing && existing.deletedAt) {
      await existing.restore({ transaction: t });
      await existing.update(
        {
          name: data.name,
          ...(data.phone !== undefined ? { phone: data.phone || null } : {}),
          passwordHash,
          roleId: restoredRoleId,
          status: USER_STATUS.ACTIVE,
          emailVerified,
          mustChangePassword,
          inviteRevokedAt: null,
          credentialVersion: (existing.credentialVersion ?? 0) + 1,
          sessionVersion: (existing.sessionVersion ?? 0) + 1,
          emailVerificationVersion: (existing.emailVerificationVersion ?? 0) + 1,
          ...(data.emailMarketingConsent !== undefined ? { emailMarketingConsent: data.emailMarketingConsent } : {}),
          deletedBy: null,
          updatedBy: actorId,
        },
        { transaction: t },
      );
      await authRepository.deleteRefreshTokensByUser(existing.id, { transaction: t });
      t.afterCommit(() => invalidateBlockedUserCache(existing.id));
      user = existing;
    } else {
      user = await User.create(
        {
          name: data.name,
          email: data.email,
          phone: data.phone ?? null,
          passwordHash,
          roleId: customerRole.id,
          status: USER_STATUS.ACTIVE,
          emailVerified,
          mustChangePassword,
          emailMarketingConsent: Boolean(data.emailMarketingConsent),
          createdBy: actorId,
          updatedBy: actorId,
        },
        { transaction: t },
      );
    }

    if (data.initialAddress) {
      await addressesRepository.clearDefaultsForUser(user.id, { transaction: t });
      await Address.create(
        {
          userId: user.id,
          recipientName: data.initialAddress.recipientName ?? user.name,
          recipientPhone: data.initialAddress.recipientPhone ?? user.phone ?? null,
          line1: data.initialAddress.line1,
          line2: data.initialAddress.line2 ?? null,
          city: data.initialAddress.city,
          state: data.initialAddress.state,
          country: data.initialAddress.country ?? 'India',
          pincode: data.initialAddress.pincode,
          gstin: data.initialAddress.gstin ?? null,
          isDefault: true,
          deliveryInstructions: data.initialAddress.deliveryInstructions ?? null,
          createdBy: actorId,
        },
        { transaction: t },
      );
    }

    const notification = await stageCreationIntent(user, isPasswordMode ? (emailVerified ? 'welcome' : 'verification') : 'setup', t, {
      actorId,
    });
    await logAudit({
      actorId,
      action: isRestore ? 'USER_RESTORED_BY_ADMIN' : 'USER_CREATED_BY_ADMIN',
      entityType: 'User',
      entityId: user.id,
      metadata: {
        email: user.email,
        name: user.name,
        role: user.vendorId ? roleNameOf(user) : ROLES.CUSTOMER,
        onboardingMode: data.onboardingMode,
        emailVerified,
        mustChangePassword,
        hasInitialAddress: Boolean(data.initialAddress),
        createdByAdmin: true,
      },
      transaction: t,
    });

    return {
      id: user.id,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        phone: user.phone ?? null,
        role: user.vendorId ? roleNameOf(user) : ROLES.CUSTOMER,
        status: USER_STATUS.ACTIVE,
        vendorId: user.vendorId ?? null,
        emailVerified,
        mustChangePassword,
        hasPassword: Boolean(passwordHash),
        emailMarketingConsent: Boolean(user.emailMarketingConsent),
        createdBy: user.createdBy ?? actorId,
        createdAt: user.createdAt,
        creation: { outcome: isRestore ? ('RESTORED' as const) : ('CREATED' as const), notification },
      },
    };
  };

  return transaction ? create(transaction) : sequelize.transaction(create);
}

/** Compatibility entry point for internal callers that only need the ID. */
export async function createUserByAdmin(actorId: string, data: AdminCreateUserRequest): Promise<string> {
  return (await createUserByAdminWithOutcome(actorId, data)).id;
}

export { resendUserInviteByAdmin, revokeUserInviteByAdmin } from './usersAdminInvites';
