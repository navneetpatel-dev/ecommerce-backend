import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { env } from '@config/env';
import { redisClient, withRedis } from '@config/redis';
import { User } from '@database/models/user.model';
import { Role } from '@database/models/role.model';
import { ROLES } from '@core/constants/statuses';
import { ForbiddenError, NotFoundError, ValidationError } from '@core/errors';
import { resolvePermissionsForUser } from '@middleware/rbac.middleware';
import { roleNameOf } from '@utils/userRole';
import { logAudit } from '@modules/audit/audit.service';
import { assertSellerMaySignIn } from './sellerStanding';
import type { JwtPayload } from './auth.types';
import type { ImpersonationResult } from './auth.service';

export const IMPERSONATION_TOKEN_SECONDS = 30 * 60;
const revokedKey = (tokenId: string) => `impersonation:revoked:${tokenId}`;

/** True once the admin has ended that session. If Redis is down the token simply runs to its 30 minutes. */
export async function isImpersonationRevoked(tokenId: string | undefined): Promise<boolean> {
  if (!tokenId) return false;
  return (await withRedis(() => redisClient.exists(revokedKey(tokenId)))) === 1;
}

/** Starts a support session: a short token that acts as the target, and says who is really acting. */
export async function startImpersonation(
  actingAdmin: { id: string; role?: { name: string } } | string,
  targetUserId: string,
  reason?: string,
): Promise<ImpersonationResult> {
  const actingAdminId = typeof actingAdmin === 'string' ? actingAdmin : actingAdmin.id;
  if (actingAdminId === targetUserId) throw new ValidationError({ userId: ['You cannot impersonate your own account'] });

  const target = await User.findByPk(targetUserId, { include: [{ model: Role, as: 'role' }] });
  if (!target) throw new NotFoundError('User');

  const roleName = roleNameOf(target);
  if (roleName === ROLES.SUPER_ADMIN) throw new ForbiddenError('Super admin accounts cannot be impersonated');
  await assertSellerMaySignIn(target.vendorId);

  let actingAdminRoleName: string | undefined = typeof actingAdmin !== 'string' ? actingAdmin.role?.name : undefined;
  if (!actingAdminRoleName) {
    const actingUser = await User.findByPk(actingAdminId, { include: [{ model: Role, as: 'role' }] });
    actingAdminRoleName = actingUser ? roleNameOf(actingUser) : undefined;
  }
  if (actingAdminRoleName !== ROLES.SUPER_ADMIN) throw new ForbiddenError('Only the super admin can impersonate an account');

  const payload: JwtPayload = {
    sub: target.id,
    email: target.email,
    roleId: target.roleId,
    vendorId: target.vendorId,
    roleName,
    impersonatedBy: actingAdminId,
    // Without the user's current session version the token is refused for anyone who ever changed their password.
    sessionVersion: target.sessionVersion ?? 0,
    jti: randomUUID(),
  };
  const accessToken = jwt.sign(payload, env.JWT_SECRET, { expiresIn: IMPERSONATION_TOKEN_SECONDS } as jwt.SignOptions);
  const permissions = await resolvePermissionsForUser({ roleId: target.roleId, role: { name: roleName } });

  await logAudit({
    actorId: actingAdminId,
    action: 'IMPERSONATION_STARTED',
    entityType: 'User',
    entityId: target.id,
    metadata: { userId: target.id, targetRole: roleName, ...(reason ? { reason } : {}), expiresInMinutes: IMPERSONATION_TOKEN_SECONDS / 60 },
  });

  return {
    accessToken,
    user: {
      id: target.id,
      email: target.email,
      name: target.name,
      role: roleName,
      vendorId: target.vendorId,
      permissions,
      impersonatedBy: actingAdminId,
    },
  };
}

/** Ends a support session now: the token stops working, not just in the browser. */
export async function stopImpersonation(request: { userId: string; impersonatedBy?: string | null; bearer: string }): Promise<void> {
  if (!request.impersonatedBy) throw new ValidationError({ session: ['This is not a support session'] });
  const decoded = jwt.decode(request.bearer) as JwtPayload & { exp?: number };
  if (decoded?.jti && decoded.exp) {
    const seconds = Math.max(1, decoded.exp - Math.floor(Date.now() / 1000));
    await withRedis(() => redisClient.set(revokedKey(decoded.jti!), '1', 'EX', seconds));
  }
  await logAudit({
    actorId: request.impersonatedBy,
    action: 'IMPERSONATION_STOPPED',
    entityType: 'User',
    entityId: request.userId,
    metadata: { userId: request.userId },
  });
}
