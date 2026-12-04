import { Vendor } from '@database/models/vendor.model';
import { sequelize } from '@database/models';
import { NotificationLog } from '@database/models/notificationLog.model';
import { User } from '@database/models/user.model';
import { signPasswordResetToken } from '@modules/auth/passwordResetToken';
import { emailVerifyActionUrl } from '@modules/auth/emailVerifyLink';
import { env } from '@config/env';
import type { EmailTemplateData } from './templates/registry';
import { issueWelcomeCoupon } from './events/accountEvents';
import type { CreationMailAction } from './creationIntents';
type Intent = { action: CreationMailAction; version: number; requestedAt: number; issuedAt?: number; vendorId?: string };
/** Never persist a raw credential URL, revive an old intent, or extend its expiry on worker retry. */
export async function prepareCreationIntent(logId: string): Promise<EmailTemplateData | null | undefined> {
  const existing = await NotificationLog.findByPk(logId);
  if (!existing?.payload?.creationIntent) {
    if (existing && ['ADMIN_USER_INVITE', 'ADMIN_VENDOR_OWNER_INVITE', 'PASSWORD_RESET', 'EMAIL_VERIFICATION'].includes(existing.type)) {
      await existing.update({
        status: 'FAILED',
        errorCategory: 'SUPERSEDED',
        error: 'Legacy credential message retired; request a fresh email',
      });
      return null;
    }
    return undefined;
  }
  return sequelize.transaction(async (transaction) => {
    const log = await NotificationLog.findByPk(logId, { transaction, lock: transaction.LOCK.UPDATE });
    const intent = log?.payload?.creationIntent as Intent | undefined;
    if (!log || !intent) return undefined;
    const user = await User.findByPk(log.userId!, { transaction });
    const now = Math.floor(Date.now() / 1000);
    const currentVersion = ['verification', 'welcome'].includes(intent.action)
      ? (user?.emailVerificationVersion ?? 0)
      : (user?.credentialVersion ?? 0);
    const missingApplication =
      intent.action === 'application' &&
      (!intent.vendorId || user?.vendorId !== intent.vendorId || !(await Vendor.findByPk(intent.vendorId, { transaction })));
    const stale =
      missingApplication ||
      !user ||
      user.status !== 'ACTIVE' ||
      (['setup', 'reset', 'verification', 'welcome'].includes(intent.action) && currentVersion !== intent.version);
    const expired =
      Date.now() - intent.requestedAt > 24 * 60 * 60 * 1000 ||
      (intent.issuedAt !== undefined && now - intent.issuedAt >= (intent.action === 'verification' ? 2 * 24 * 60 * 60 : 15 * 60));
    if (stale || expired) {
      await log.update(
        {
          status: 'FAILED',
          errorCategory: stale ? 'SUPERSEDED' : 'EXPIRED',
          error: stale ? 'This onboarding message has been superseded' : 'Request a fresh onboarding email',
        },
        { transaction },
      );
      return null;
    }
    const issuedAt = intent.issuedAt ?? now;
    const template = { ...((log.payload?.templateData as EmailTemplateData) ?? {}) };
    if (intent.action === 'setup' || intent.action === 'reset') {
      if (intent.action === 'setup' && (user!.passwordHash || user!.googleId)) {
        await log.update({ status: 'FAILED', errorCategory: 'SUPERSEDED', error: 'Setup has completed' }, { transaction });
        return null;
      }
      if (intent.issuedAt === undefined) {
        await log.update({ payload: { ...log.payload, creationIntent: { ...intent, issuedAt } } }, { transaction });
      }
      const token = signPasswordResetToken(user!, intent.action, issuedAt);
      template.actionUrl = `${env.CLIENT_URL.replace(/\/$/, '')}/reset-password?token=${encodeURIComponent(token)}`;
    } else if (intent.action === 'verification') {
      if (user!.emailVerified) {
        await log.update({ status: 'FAILED', errorCategory: 'SUPERSEDED', error: 'Email is already verified' }, { transaction });
        return null;
      }
      if (intent.issuedAt === undefined) {
        await log.update({ payload: { ...log.payload, creationIntent: { ...intent, issuedAt } } }, { transaction });
      }
      template.actionUrl = emailVerifyActionUrl(user!.id, intent.version, issuedAt);
    }
    if (intent.action === 'welcome') {
      if (!user!.emailVerified) {
        await log.update(
          { status: 'FAILED', errorCategory: 'SUPERSEDED', error: 'Email must be verified before welcome benefits' },
          { transaction },
        );
        return null;
      }
      const offer = await issueWelcomeCoupon(user!.id);
      if (offer)
        Object.assign(template, {
          couponCode: offer.code,
          codeBox: { code: offer.code, caption: offer.summary },
          expiresAt: offer.endDate.toISOString().slice(0, 10),
        });
    }
    return template;
  });
}
