import bcrypt from 'bcrypt';
import { Op, type Transaction } from 'sequelize';
import { env } from '@config/env';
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
import { Vendor } from '@database/models/vendor.model';
import { logAudit } from '@modules/audit/audit.service';
import { authRepository } from '@modules/auth/auth.repository';
import { emailVerifyActionUrl } from '@modules/auth/emailVerifyLink';
import { signPasswordResetToken } from '@modules/auth/passwordResetToken';
import { notifyWelcome } from '@modules/notifications/events/accountEvents';
import { notificationsService } from '@modules/notifications/notifications.service';
import type { AdminCreateUserRequest } from './users.dto';
import { usersRepository } from './users.repository';

export type UserLastInvite = {
  type: string;
  status: string;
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
    attributes: ['type', 'status', 'sentAt', 'createdAt'],
  });
  if (!row) return null;
  return {
    type: row.type,
    status: row.status,
    sentAt: row.sentAt ?? null,
    createdAt: row.createdAt,
  };
}

export async function createUserByAdmin(actorId: string, data: AdminCreateUserRequest): Promise<string> {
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
  const isRestore = Boolean(existing?.deletedAt);

  const created = await sequelize.transaction(async (t: Transaction) => {
    let user: User;
    if (existing && existing.deletedAt) {
      await existing.restore({ transaction: t });
      await existing.update(
        {
          name: data.name,
          phone: data.phone ?? null,
          passwordHash,
          roleId: existing.vendorId ? existing.roleId : customerRole.id,
          status: USER_STATUS.ACTIVE,
          emailVerified,
          mustChangePassword,
          inviteRevokedAt: null,
          emailMarketingConsent: Boolean(data.emailMarketingConsent),
          deletedBy: null,
          updatedBy: actorId,
        },
        { transaction: t },
      );
      await authRepository.deleteRefreshTokensByUser(existing.id);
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

    await logAudit({
      actorId,
      action: isRestore ? 'USER_RESTORED_BY_ADMIN' : 'USER_CREATED_BY_ADMIN',
      entityType: 'User',
      entityId: user.id,
      metadata: {
        email: user.email,
        name: user.name,
        role: ROLES.CUSTOMER,
        onboardingMode: data.onboardingMode,
        emailVerified,
        mustChangePassword,
        hasInitialAddress: Boolean(data.initialAddress),
        createdByAdmin: true,
      },
      transaction: t,
    });

    return user;
  });

  if (!isPasswordMode) {
    const token = signPasswordResetToken({ id: created.id, passwordHash: null, inviteRevokedAt: null });
    const actionUrl = `${env.CLIENT_URL}/reset-password?token=${encodeURIComponent(token)}`;
    void notificationsService.sendAdminUserInvite(created.id, { actionUrl, name: created.name });
  } else if (!emailVerified) {
    void notificationsService.sendEmailVerification(created.id, {
      actionUrl: emailVerifyActionUrl(created.id),
    });
  } else {
    void notifyWelcome(created.id, created.name);
  }

  return created.id;
}

export async function resendUserInviteByAdmin(userId: string, actorId: string) {
  const user = await usersRepository.findById(userId);
  if (!user) throw new NotFoundError('User');
  if (user.status === USER_STATUS.BLOCKED) {
    throw new ValidationError('Cannot send setup or verification email to a blocked user');
  }

  let kind: 'SETUP' | 'VERIFICATION';
  if (!user.passwordHash && !user.googleId) {
    if (user.inviteRevokedAt) {
      await user.update({ inviteRevokedAt: null, updatedBy: actorId });
    }
    const token = signPasswordResetToken({ id: user.id, passwordHash: null, inviteRevokedAt: null });
    const actionUrl = `${env.CLIENT_URL}/reset-password?token=${encodeURIComponent(token)}`;
    if (user.vendorId) {
      const vendor = await Vendor.findByPk(user.vendorId, { attributes: ['id', 'businessName'] });
      await notificationsService.sendAdminVendorOwnerInvite(
        user.id,
        user.vendorId,
        { actionUrl, name: user.name, businessName: vendor?.businessName ?? 'your store' },
        { strict: true },
      );
    } else {
      await notificationsService.sendAdminUserInvite(user.id, { actionUrl, name: user.name }, { strict: true });
    }
    kind = 'SETUP';
  } else if (!user.emailVerified) {
    await notificationsService.sendEmailVerification(
      user.id,
      { actionUrl: emailVerifyActionUrl(user.id) },
      { strict: true, resend: true },
    );
    kind = 'VERIFICATION';
  } else {
    throw new ValidationError('User already has a password and verified email');
  }

  await logAudit({
    actorId,
    action: 'USER_INVITE_RESENT',
    entityType: 'User',
    entityId: user.id,
    metadata: {
      email: user.email,
      kind,
      ...(user.vendorId ? { vendorId: user.vendorId } : {}),
    },
  });

  return { kind };
}

export async function revokeUserInviteByAdmin(userId: string, actorId: string) {
  const user = await usersRepository.findById(userId);
  if (!user) throw new NotFoundError('User');
  if (user.passwordHash) {
    throw new ValidationError('User has already set a password; there is no pending setup invite to revoke');
  }

  const revokedAt = new Date();
  await user.update({ inviteRevokedAt: revokedAt, updatedBy: actorId });
  await logAudit({
    actorId,
    action: 'USER_INVITE_REVOKED',
    entityType: 'User',
    entityId: user.id,
    metadata: {
      email: user.email,
      revokedAt: revokedAt.toISOString(),
      ...(user.vendorId ? { vendorId: user.vendorId } : {}),
    },
  });

  return { revokedAt };
}
