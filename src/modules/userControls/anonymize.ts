import { Op } from 'sequelize';
import { notificationsService } from '@modules/notifications/notifications.service';
import { z } from 'zod';
import { sequelize } from '@database/models';
import { Address } from '@database/models/address.model';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { User } from '@database/models/user.model';
import { REFUND_STATUS, ROLES, USER_STATUS } from '@core/constants/statuses';
import { ValidationError } from '@core/errors';
import { cascadeDeleteEntityMedia, deleteS3ObjectsByUrls, S3_ENTITY_TYPES } from '@core/s3';
import { logAudit } from '@modules/audit/audit.service';
import { authRepository } from '@modules/auth/auth.repository';
import { walletService } from '@modules/wallet/wallet.service';
import { lockEditable } from './adminProfile';
import { assertUserSettled } from './deletionGuards';
import { DELETED_USER_NAME, scrubCustomerData } from './anonymizeScrub';

export const AnonymizeSchema = z
  .object({
    confirmEmail: z
      .string()
      .trim()
      .max(255, 'Email address must be at most 255 characters')
      .toLowerCase()
      .email('Enter a valid email address'),
    reason: z
      .string()
      .trim()
      .min(10, 'Give a reason of at least 10 characters')
      .max(500, 'Reason must be at most 500 characters'),
  })
  .strict();
export type AnonymizeRequest = z.infer<typeof AnonymizeSchema>;

/**
 * Erases what identifies a customer (name, contact details, sign-in methods, addresses, picture) and keeps
 * their orders and money records, which the business must keep. It cannot be undone, so the admin types the
 * customer's email to confirm, and it is refused while anything is still owed either way.
 */
export async function anonymizeCustomer(userId: string, data: AnonymizeRequest, actor: { id: string }): Promise<void> {
  let originalEmail = '';
  const files = await sequelize.transaction(async (t) => {
    const user = await lockEditable(userId, actor, t);
    if (user.anonymizedAt) throw new ValidationError('This account is already anonymized');
    const role = (user as User & { role?: { name?: string } }).role?.name;
    if (role !== ROLES.CUSTOMER) throw new ValidationError('Only customer accounts can be anonymized');
    if (data.confirmEmail !== user.email.toLowerCase()) throw new ValidationError({ confirmEmail: ["That is not this customer's email"] });
    await assertUserSettled(userId);
    if ((await walletService.getBalance(userId, t)) > 0) throw new ValidationError('This customer still has wallet money. Settle it first.');
    const owed = await ReturnRequest.count({ where: { userId, refundStatus: { [Op.in]: [REFUND_STATUS.PENDING, REFUND_STATUS.INITIATED] } }, transaction: t });
    if (owed) throw new ValidationError(`This customer has ${owed} refund(s) still being paid. Wait for them to finish.`);

    await Address.update(
      { line1: 'Removed', line2: null, city: 'Removed', pincode: '000000', deliveryInstructions: null, recipientName: null, recipientPhone: null, lat: null, lng: null, gstin: null },
      { where: { userId }, transaction: t },
    );
    await authRepository.deleteRefreshTokensByUser(userId, { transaction: t });
    originalEmail = user.email;
    const removedFiles = await scrubCustomerData({ userId, originalEmail: user.email, originalName: user.name }, t);
    await user.update(
      {
        name: DELETED_USER_NAME,
        email: `anonymized-${user.id}@anonymized.invalid`,
        phone: null,
        avatarUrl: null,
        passwordHash: null,
        googleId: null,
        emailVerified: false,
        emailMarketingConsent: false,
        emailSuppressed: true,
        status: USER_STATUS.BLOCKED,
        blockedReason: 'Account anonymized',
        blockedAt: new Date(),
        blockedUntil: null,
        blockedBy: actor.id,
        anonymizedAt: new Date(),
        sessionVersion: (user.sessionVersion ?? 0) + 1,
      },
      { transaction: t },
    );
    await logAudit({ actorId: actor.id, action: 'USER_ANONYMIZED', entityType: 'User', entityId: userId, metadata: { userId, reason: data.reason }, transaction: t });
    return removedFiles;
  });
  // Files go only once the erasure has committed: a rolled-back erasure must not lose them.
  await deleteS3ObjectsByUrls(files);
  // The confirmation goes to the address they had; the mail log forgets that address once it is sent.
  void notificationsService.sendAccountAnonymized(originalEmail, userId).catch(() => undefined);
  await cascadeDeleteEntityMedia(S3_ENTITY_TYPES.USERS, userId);
}
