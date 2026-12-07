import { isImpersonationRevoked } from '@modules/auth/impersonation';
import { enforceCredentialPolicy } from './credentialPolicy';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '@config/env';
import { User } from '@database/models/user.model';
import { Role } from '@database/models/role.model';
import { BEARER_PREFIX } from '@core/constants/http';
import { USER_STATUS } from '@core/constants/statuses';
import { ERROR_CODES, ERROR_MESSAGES, type ErrorCode } from '@core/constants/errors';
import { AppError } from '@core/errors/AppError';
import { sendApiError } from '@core/http/sendApiError';
import { roleNameOf } from '@utils/userRole';
import type { JwtPayload } from '@modules/auth/auth.types';
import { suspendedSellerMessage } from '@modules/auth/sellerStanding';
import { setImpersonatedBy } from '@core/context/requestContext';
/** Compatibility hook: authorization reads stored state on every request across instances.
 * No local/Redis refusal cache may resurrect privileges or delay restored-account recovery.
 */
export function invalidateBlockedUserCache(_userId?: string) {}

function unauthorized(res: Response, code: ErrorCode, message: string) {
  sendApiError(res, new AppError(message, 401, code));
}

export async function loadUserFromBearer(authHeader: string) {
  const token = authHeader.slice(BEARER_PREFIX.length).trim();
  if (!token) {
    return { error: { code: ERROR_CODES.UNAUTHORIZED, message: ERROR_MESSAGES.INVALID_TOKEN } as const };
  }

  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }) as JwtPayload;

    // Role, ownership and credential state are authoritative in the database, not stale JWT claims.
    if (decoded.impersonatedBy && (await isImpersonationRevoked(decoded.jti))) {
      return { error: { code: ERROR_CODES.UNAUTHORIZED, message: ERROR_MESSAGES.INVALID_TOKEN } as const };
    }

    const current = await User.findByPk(decoded.sub, {
      include: [{ model: Role, as: 'role' }],
      attributes: ['id', 'email', 'roleId', 'vendorId', 'status', 'mustChangePassword', 'sessionVersion'],
    });
    if (!current || current.status !== USER_STATUS.ACTIVE || (decoded.sessionVersion ?? 0) !== (current.sessionVersion ?? 0)) {
      return { error: { code: ERROR_CODES.UNAUTHORIZED, message: ERROR_MESSAGES.INVALID_TOKEN } as const };
    }
    const suspended = await suspendedSellerMessage(current.vendorId);
    if (suspended) return { error: { code: ERROR_CODES.SELLER_ACCOUNT_SUSPENDED, message: suspended } };
    const roleName = roleNameOf(current);
    return {
      user: {
        id: decoded.sub,
        email: current.email,
        roleId: current.roleId,
        vendorId: current.vendorId,
        mustChangePassword: Boolean(current.mustChangePassword),
        role: { name: roleName },
        impersonatedBy: decoded.impersonatedBy ?? null,
      },
    };
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      return {
        error: { code: ERROR_CODES.TOKEN_EXPIRED, message: ERROR_MESSAGES.TOKEN_EXPIRED } as const,
      };
    }
    return { error: { code: ERROR_CODES.UNAUTHORIZED, message: ERROR_MESSAGES.INVALID_TOKEN } as const };
  }
}

export const authenticate = async (req: Request, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith(BEARER_PREFIX)) {
    unauthorized(res, ERROR_CODES.UNAUTHORIZED, ERROR_MESSAGES.AUTH_REQUIRED);
    return;
  }

  const result = await loadUserFromBearer(authHeader);
  if ('error' in result && result.error) {
    unauthorized(res, result.error.code, result.error.message);
    return;
  }

  req.user = result.user!;
  if (!enforceCredentialPolicy(req, res)) return;
  setImpersonatedBy(req.user.impersonatedBy ?? null);
  next();
};

/**
 * Attaches req.user when a valid Bearer token is present.
 * Guests (no Authorization) continue. A present but expired/invalid Bearer returns 401
 * so clients can refresh — never silently treat an expired session as a guest cart.
 */
export const optionalAuthenticate = async (req: Request, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith(BEARER_PREFIX)) {
    next();
    return;
  }

  const result = await loadUserFromBearer(authHeader);
  if ('error' in result && result.error) {
    unauthorized(res, result.error.code, result.error.message);
    return;
  }

  req.user = result.user!;
  if (!enforceCredentialPolicy(req, res)) return;
  setImpersonatedBy(req.user.impersonatedBy ?? null);
  next();
};
