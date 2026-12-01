import { Op } from 'sequelize';
import { sequelize } from '@database/models';
import { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { NotificationLog } from '@database/models/notificationLog.model';
import { NotFoundError, ValidationError } from '@core/errors';
import { logAudit } from '@modules/audit/audit.service';
import { rotateCredentialAction } from '@modules/auth/credentialActions';
import { stageCreationIntent } from '@modules/notifications/creationIntents';
export async function resendUserInviteByAdmin(userId: string, actorId: string) {
  return sequelize.transaction(async (t) => {
    let user = await User.findByPk(userId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!user) throw new NotFoundError('User');
    if (user.status !== 'ACTIVE') throw new ValidationError('Cannot send onboarding mail to a blocked account');
    const vendor = user.vendorId ? await Vendor.findByPk(user.vendorId, { transaction: t }) : null;
    let kind: 'SETUP' | 'VERIFICATION';
    if (!user.passwordHash && !user.googleId) {
      user = await rotateCredentialAction(user, t, true);
      kind = 'SETUP';
    } else if (!user.emailVerified) {
      await user.update({ emailVerificationVersion: (user.emailVerificationVersion ?? 0) + 1, updatedBy: actorId }, { transaction: t });
      kind = 'VERIFICATION';
    } else throw new ValidationError('User already has a password and verified email');
    const notification = await stageCreationIntent(user, kind === 'SETUP' ? 'setup' : 'verification', t, {
      actorId,
      ...(vendor ? { vendorId: vendor.id, businessName: vendor.businessName } : {}),
    });
    await logAudit({
      actorId,
      action: 'USER_INVITE_RESENT',
      entityType: 'User',
      entityId: user.id,
      metadata: { email: user.email, kind, ...(vendor ? { vendorId: vendor.id } : {}) },
      transaction: t,
    });
    return { kind, notification };
  });
}
export async function revokeUserInviteByAdmin(userId: string, actorId: string) {
  return sequelize.transaction(async (t) => {
    const user = await User.findByPk(userId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!user) throw new NotFoundError('User');
    if (user.passwordHash || user.googleId)
      throw new ValidationError('User has already set a password; there is no pending setup invite to revoke');
    const revokedAt = new Date();
    await user.update(
      { inviteRevokedAt: revokedAt, credentialVersion: (user.credentialVersion ?? 0) + 1, updatedBy: actorId },
      { transaction: t },
    );
    await NotificationLog.update(
      { status: 'FAILED', errorCategory: 'SUPERSEDED', error: 'Setup invitation revoked' },
      {
        where: { userId, status: 'PENDING', type: { [Op.in]: ['ADMIN_USER_INVITE', 'ADMIN_VENDOR_OWNER_INVITE', 'PASSWORD_RESET'] } },
        transaction: t,
      },
    );
    await logAudit({
      actorId,
      action: 'USER_INVITE_REVOKED',
      entityType: 'User',
      entityId: user.id,
      metadata: { email: user.email, revokedAt: revokedAt.toISOString(), ...(user.vendorId ? { vendorId: user.vendorId } : {}) },
      transaction: t,
    });
    return { revokedAt };
  });
}
