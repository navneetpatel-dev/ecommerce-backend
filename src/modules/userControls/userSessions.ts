import { Op, type Transaction } from 'sequelize';
import { assertNotSuperAdmin, superAdminProtected } from './adminTarget';
import { sequelize } from '@database/models';
import { RefreshToken } from '@database/models/refreshToken.model';
import { Role } from '@database/models/role.model';
import { User } from '@database/models/user.model';
import { ROLES, USER_STATUS } from '@core/constants/statuses';
import { ForbiddenError, NotFoundError, ValidationError } from '@core/errors';
import { logAudit } from '@modules/audit/audit.service';
import { authRepository } from '@modules/auth/auth.repository';
import { scheduleCredentialMail } from '@modules/auth/credentialMail';
import { describeDevice } from '@modules/auth/loginDevices';
import type { ForcePasswordResetRequest } from './userControls.dto';

type Actor = { id: string };

/** The account an admin may act on: not their own, and never a Super Admin's. */
async function lockTarget(userId: string, actor: Actor, transaction: Transaction): Promise<User> {
  if (actor.id === userId) throw new ForbiddenError('Use your own sign-out for your own account');
  const user = await User.findByPk(userId, { include: [{ model: Role, as: 'role' }], transaction, lock: { level: transaction.LOCK.UPDATE, of: User } });
  if (!user) throw new NotFoundError('User');
  if ((user as User & { role?: { name?: string } }).role?.name === ROLES.SUPER_ADMIN) throw superAdminProtected();
  return user;
}

/** Ends every session: access tokens stop working on the next request, and nothing can be renewed. */
async function endSessions(user: User, transaction: Transaction): Promise<number> {
  await user.update({ sessionVersion: (user.sessionVersion ?? 0) + 1 }, { transaction });
  return authRepository.deleteRefreshTokensByUser(user.id, { transaction });
}

export async function forceLogoutUser(userId: string, actor: Actor, reason?: string): Promise<{ sessionsEnded: number }> {
  return sequelize.transaction(async (transaction) => {
    const user = await lockTarget(userId, actor, transaction);
    const sessionsEnded = await endSessions(user, transaction);
    await logAudit({
      actorId: actor.id,
      action: 'USER_FORCE_LOGOUT',
      entityType: 'User',
      entityId: userId,
      metadata: { userId, sessionsEnded, ...(reason ? { reason } : {}) },
      transaction,
    });
    return { sessionsEnded };
  });
}

/** Every login of one store (the owner, and any other user linked to it). */
export async function forceLogoutVendor(vendorId: string, actor: Actor, reason?: string): Promise<{ usersLoggedOut: number }> {
  const users = await User.findAll({ where: { vendorId }, attributes: ['id'] });
  let usersLoggedOut = 0;
  for (const { id } of users) {
    if (id === actor.id) continue;
    await forceLogoutUser(id, actor);
    usersLoggedOut += 1;
  }
  await logAudit({
    actorId: actor.id,
    action: 'VENDOR_FORCE_LOGOUT',
    entityType: 'Vendor',
    entityId: vendorId,
    metadata: { vendorId, usersLoggedOut, ...(reason ? { reason } : {}) },
  });
  return { usersLoggedOut };
}

export async function forcePasswordReset(userId: string, request: ForcePasswordResetRequest, actor: Actor): Promise<{ mode: string }> {
  await sequelize.transaction(async (transaction) => {
    const user = await lockTarget(userId, actor, transaction);
    if (user.status !== USER_STATUS.ACTIVE) throw new ValidationError('A blocked account cannot be reset until it is unblocked');
    if (!user.passwordHash) throw new ValidationError('This account has no password to reset: it signs in another way, or setup is not finished');
    await user.update({ mustChangePassword: true }, { transaction });
    await endSessions(user, transaction);
    await logAudit({
      actorId: actor.id,
      action: 'USER_FORCE_PASSWORD_RESET',
      entityType: 'User',
      entityId: userId,
      metadata: { userId, mode: request.mode, ...(request.reason ? { reason: request.reason } : {}) },
      transaction,
    });
  });
  // The link is its own transaction: it rotates the credential version so older links stop working.
  if (request.mode === 'SEND_LINK') await scheduleCredentialMail(userId, 'reset');
  return { mode: request.mode };
}

export type SessionView = {
  family: string;
  device: string;
  ipAddress: string | null;
  signedInAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date;
};

/** Where the person is signed in, one row per session, newest first. */
export async function listUserSessions(userId: string): Promise<SessionView[]> {
  await assertNotSuperAdmin(userId);
  if (!(await User.findByPk(userId, { attributes: ['id'] }))) throw new NotFoundError('User');
  const tokens = await RefreshToken.findAll({
    where: { userId, expiresAt: { [Op.gt]: new Date() } },
    order: [['createdAt', 'DESC']],
  });
  const byFamily = new Map<string, RefreshToken>();
  for (const token of tokens) if (!byFamily.has(token.family)) byFamily.set(token.family, token);
  return [...byFamily.values()].map((token) => ({
    family: token.family,
    device: describeDevice(token.userAgent),
    ipAddress: token.ipAddress,
    signedInAt: token.createdAt,
    lastUsedAt: token.lastUsedAt,
    expiresAt: token.expiresAt,
  }));
}

/** Ends one session. Its access token lapses on its own within minutes. */
export async function revokeUserSession(userId: string, family: string, actor: Actor): Promise<void> {
  if (actor.id === userId) throw new ForbiddenError('Use your own sign-out for your own account');
  const user = await User.findByPk(userId, { include: [{ model: Role, as: 'role' }] });
  if (!user) throw new NotFoundError('User');
  if ((user as User & { role?: { name?: string } }).role?.name === ROLES.SUPER_ADMIN) throw superAdminProtected();
  const ended = await RefreshToken.destroy({ where: { userId, family } });
  if (!ended) throw new NotFoundError('Session');
  await logAudit({ actorId: actor.id, action: 'USER_SESSION_REVOKED', entityType: 'User', entityId: userId, metadata: { userId, family } });
}
