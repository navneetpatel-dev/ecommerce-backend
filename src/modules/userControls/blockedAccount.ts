import { Op, type Transaction } from 'sequelize';
import { User } from '@database/models/user.model';
import { Role } from '@database/models/role.model';
import { USER_STATUS } from '@core/constants/statuses';
import { ERROR_CODES } from '@core/constants/errors';
import { AppError } from '@core/errors/AppError';
import { logAudit } from '@modules/audit/audit.service';
import { settingsService } from '@modules/settings/settings.service';
import { formatBlockDate, notifyAccountStatusChange } from '@modules/notifications/events/accountEvents';

/** The fields a block writes; unblocking sets them all back to null. */
export const CLEARED_BLOCK = { blockedReason: null, blockedAt: null, blockedUntil: null, blockedBy: null } as const;

/**
 * What a blocked person is told. Only shown to someone who has just proved who they are (the right
 * password, or a verified Google sign-in): the reason is the admin's, and is not for strangers.
 */
export async function blockedAccountError(user: Pick<User, 'blockedReason' | 'blockedUntil'>): Promise<AppError> {
  const { supportEmail } = await settingsService.getPlatformSettings();
  const reason = user.blockedReason?.trim().replace(/[.\s]+$/, '');
  const message = [
    'Your account has been blocked, so you cannot sign in.',
    reason ? `Reason: ${reason}.` : '',
    user.blockedUntil ? `It will be restored automatically on ${formatBlockDate(user.blockedUntil)}.` : '',
    `If you think this is a mistake, write to ${supportEmail}.`,
  ]
    .filter(Boolean)
    .join(' ');
  return new AppError(message, 403, ERROR_CODES.ACCOUNT_BLOCKED, {
    reason: reason ?? null,
    blockedUntil: user.blockedUntil ? user.blockedUntil.toISOString() : null,
  });
}

/**
 * Ends a block whose time has passed. One conditional UPDATE, so two servers (or a server and the
 * background job) racing on the same user restore them once. Returns true when this call did it.
 */
export async function restoreIfBlockExpired(userId: string, options: { transaction?: Transaction } = {}): Promise<boolean> {
  const [changed] = await User.update(
    { status: USER_STATUS.ACTIVE, ...CLEARED_BLOCK },
    {
      where: { id: userId, status: USER_STATUS.BLOCKED, blockedUntil: { [Op.lte]: new Date() } },
      ...(options.transaction ? { transaction: options.transaction } : {}),
    },
  );
  if (!changed) return false;
  await logAudit({
    actorId: userId,
    action: 'USER_BLOCK_EXPIRED',
    entityType: 'User',
    entityId: userId,
    metadata: { userId, previousStatus: USER_STATUS.BLOCKED, newStatus: USER_STATUS.ACTIVE, automatic: true },
    ...(options.transaction ? { transaction: options.transaction } : {}),
  });
  void notifyAccountStatusChange(userId, USER_STATUS.BLOCKED, USER_STATUS.ACTIVE);
  return true;
}

/** The user row, after letting an expired block lapse, so callers see who may sign in right now. */
async function liftExpiredBlock(user: User): Promise<User> {
  if (user.status !== USER_STATUS.BLOCKED || !user.blockedUntil || user.blockedUntil > new Date()) return user;
  if (!(await restoreIfBlockExpired(user.id))) return user;
  return (await User.findByPk(user.id, { include: [{ model: Role, as: 'role' }] })) ?? user;
}

/** For someone who has proved who they are: an ended block is lifted before the status is read. */
export async function withExpiredBlockLifted(user: User): Promise<User> {
  return liftExpiredBlock(user);
}

/** For sign-in by emailed code, before anyone has proved anything. */
export async function withExpiredBlockLiftedQuietly(user: User): Promise<User | null> {
  return liftExpiredBlock(user);
}
