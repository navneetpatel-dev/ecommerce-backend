import type { Transaction } from 'sequelize';
import { superAdminProtected } from './adminTarget';
import { sequelize } from '@database/models';
import { Role } from '@database/models/role.model';
import { User } from '@database/models/user.model';
import { ERROR_CODES } from '@core/constants/errors';
import { ROLES, USER_STATUS } from '@core/constants/statuses';
import { AppError } from '@core/errors/AppError';
import { ForbiddenError, NotFoundError } from '@core/errors';
import { logAudit } from '@modules/audit/audit.service';
import { authRepository } from '@modules/auth/auth.repository';
import { usersRepository } from '@modules/users/users.repository';
import { notifyAccountStatusChange } from '@modules/notifications/events/accountEvents';
import { CLEARED_BLOCK } from './blockedAccount';
import type { UpdateUserStatusRequest } from '@modules/users/users.dto';

type Actor = { id: string; role?: { name: string } };

/**
 * Blocks or unblocks an account. A block stores why, by whom and until when, ends every session
 * at once, and tells the person. Unblocking clears all of it.
 */
export async function changeUserStatus(userId: string, data: UpdateUserStatusRequest, actor: Actor | undefined): Promise<void> {
  await sequelize.transaction(async (t: Transaction) => {
    if (actor?.id === userId) throw new ForbiddenError('Cannot change your own account status — ask another administrator');

    const user = await usersRepository.findById(userId, { include: [{ model: Role, as: 'role' }], transaction: t, lock: { level: t.LOCK.UPDATE, of: User } });
    if (!user) throw new NotFoundError('User');
    const targetRoleName = (user as User & { role?: { name?: string } }).role?.name;
    if (targetRoleName === ROLES.SUPER_ADMIN) throw superAdminProtected();
    if (user.status === data.status) {
      throw new AppError(
        data.status === USER_STATUS.BLOCKED ? 'This account is already blocked' : 'This account is not blocked',
        409,
        ERROR_CODES.ACCOUNT_STATUS_UNCHANGED,
      );
    }

    const blocking = data.status === USER_STATUS.BLOCKED;
    const blockedUntil = blocking ? (data.blockedUntil ?? null) : null;
    await usersRepository.update(
      userId,
      blocking
        ? {
            status: data.status,
            blockedReason: data.reason ?? null,
            blockedAt: new Date(),
            blockedUntil,
            blockedBy: actor?.id ?? null,
            // Ends every access token already issued, not just refresh.
            sessionVersion: user.sessionVersion + 1,
          }
        : { status: data.status, ...CLEARED_BLOCK },
      { transaction: t },
    );
    if (blocking) await authRepository.deleteRefreshTokensByUser(userId, { transaction: t });

    if (actor) {
      await logAudit({
        actorId: actor.id,
        action: 'USER_STATUS_UPDATED',
        entityType: 'User',
        entityId: userId,
        metadata: {
          userId,
          before: { status: user.status },
          after: { status: data.status, ...(blocking ? { blockedUntil: blockedUntil ? blockedUntil.toISOString() : null } : {}) },
          ...(blocking ? { reason: data.reason } : {}),
        },
        transaction: t,
      });
    }
    t.afterCommit(() => {
      void notifyAccountStatusChange(userId, user.status, data.status, blocking ? data.reason : null, blockedUntil);
    });
  });
}
