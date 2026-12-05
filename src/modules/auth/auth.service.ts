import { restorationRoleId } from './accountRestoration';
import { stageCreationIntent } from '@modules/notifications/creationIntents';
import { invalidateBlockedUserCache } from '@middleware/auth.middleware';
import { scheduleCredentialMail } from './credentialMail';
import { resetCredential, changeCredential } from './credentialActions';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { env } from '@config/env';
import { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { Role } from '@database/models/role.model';
import { sequelize } from '@database/models';
import { authRepository as repo } from './auth.repository';
import { AuthTokens, JwtPayload } from './auth.types';
import { RegisterRequest, LoginRequest } from './auth.dto';
import { AppError, NotFoundError, ValidationError, ForbiddenError } from '@core/errors';
import { logger } from '@core/logger';
import { resolvePermissionsForUser } from '@middleware/rbac.middleware';
import { redisClient, withRedis } from '@config/redis';
import { REFRESH_TOKEN_TTL_MS } from '@core/constants/http';
import { ROLES, USER_STATUS } from '@core/constants/statuses';
import { ERROR_MESSAGES, ERROR_CODES } from '@core/constants/errors';
import { roleNameOf } from '@utils/userRole';

import { recordLoginDevice } from './loginDevices';

import { otpService } from './otp.service';

import { assertSellerMaySignIn } from './sellerStanding';

import { logAudit } from '@modules/audit/audit.service';

export type SessionDeviceMeta = {
  userAgent?: string | null;
  ipAddress?: string | null;
  family?: string;
};

export type AuthUserPayload = {
  id: string;
  email: string;
  name: string;
  role: string;
  vendorId: string | null;
  vendorStatus?: string | null;
  permissions: string[];
  mustChangePassword?: boolean;
  /** Set only when this session is an admin impersonating this user. */
  impersonatedBy?: string | null;
};

export type LoginSuccess = {
  user: AuthUserPayload;
  accessToken: string;
  refreshToken: string;
};

/**
 * Registration no longer issues a session (Rule: unverified accounts cannot
 * log in, so there's nothing valid to hand back yet) — just enough for the
 * UI to show "check your email" with the right name/address.
 */
export type RegisterResult = {
  user: { id: string; email: string; name: string };
  requiresVerification: true;
};

export type CurrentAuthUser = AuthUserPayload & {
  phone: string | null;
  emailVerified: boolean;
  emailMarketingConsent: boolean;
  avatarUrl: string | null;
};

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function generateAccessToken(payload: JwtPayload): string {
  return jwt.sign(payload, env.JWT_SECRET, { expiresIn: env.JWT_ACCESS_EXPIRY } as jwt.SignOptions);
}

async function generateRefreshToken(userId: string, meta: SessionDeviceMeta = {}): Promise<string> {
  const raw = crypto.randomBytes(40).toString('hex');
  const tokenHash = hashToken(raw);
  const family = meta.family ?? crypto.randomUUID();
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);

  await repo.createRefreshToken({
    userId,
    tokenHash,
    expiresAt,
    family,
    userAgent: meta.userAgent ?? null,
    ipAddress: meta.ipAddress ?? null,
    lastUsedAt: new Date(),
  });

  return raw;
}

async function resolveVendorStatus(vendorId: string | null | undefined): Promise<string | null> {
  if (!vendorId) return null;
  const vendor = await Vendor.findByPk(vendorId, { attributes: ['status'] });
  return vendor?.status ?? null;
}

function toUserPayload(user: User): JwtPayload {
  return {
    sub: user.id,
    email: user.email,
    roleId: user.roleId,
    vendorId: user.vendorId,
    roleName: roleNameOf(user),
    sessionVersion: user.sessionVersion ?? 0,
  };
}

/** Short-lived and deliberately not renewable — impersonation should never silently persist. */
const IMPERSONATION_TOKEN_EXPIRY = '30m';

export type ImpersonationResult = {
  user: AuthUserPayload;
  accessToken: string;
};

const REFRESH_GRACE_PREFIX = 'auth:refresh-grace:';
const REFRESH_GRACE_SEC = 30;

async function markRefreshGrace(tokenHash: string, family: string): Promise<void> {
  await withRedis(() => redisClient.setex(`${REFRESH_GRACE_PREFIX}${tokenHash}`, REFRESH_GRACE_SEC, family));
}

async function readRefreshGraceFamily(tokenHash: string): Promise<string | null> {
  return withRedis(() => redisClient.get(`${REFRESH_GRACE_PREFIX}${tokenHash}`));
}

async function generateTokens(user: User, meta: SessionDeviceMeta = {}): Promise<AuthTokens> {
  const accessToken = generateAccessToken(toUserPayload(user));
  const refreshToken = await generateRefreshToken(user.id, meta);
  return { accessToken, refreshToken };
}

function serializeSession(
  token: {
    family: string;
    userAgent: string | null;
    ipAddress: string | null;
    createdAt: Date;
    lastUsedAt: Date | null;
    updatedAt: Date;
  },
  currentFamily: string | null,
) {
  return {
    id: token.family,
    family: token.family,
    userAgent: token.userAgent,
    ipAddress: token.ipAddress,
    createdAt: token.createdAt,
    lastUsedAt: token.lastUsedAt ?? token.updatedAt ?? token.createdAt,
    isCurrent: Boolean(currentFamily && token.family === currentFamily),
  };
}

export class AuthService {
  async getCurrentUser(userId: string): Promise<CurrentAuthUser> {
    const user = await repo.findByIdWithRole(userId);
    if (!user) throw new NotFoundError('User');

    const roleName = roleNameOf(user);
    const permissions = await resolvePermissionsForUser({
      roleId: user.roleId,
      role: { name: roleName },
    });
    const vendorStatus = await resolveVendorStatus(user.vendorId);

    return {
      id: user.id,
      email: user.email,
      name: user.name,
      phone: user.phone,
      role: roleName,
      vendorId: user.vendorId,
      vendorStatus,
      emailVerified: user.emailVerified,
      mustChangePassword: Boolean(user.mustChangePassword),
      emailMarketingConsent: user.emailMarketingConsent,
      avatarUrl: user.avatarUrl,
      permissions,
    };
  }

  async register(dto: RegisterRequest): Promise<RegisterResult> {
    const existing = await repo.findByEmailIncludingDeleted(dto.email);

    if (existing && !existing.deletedAt) {
      throw new ValidationError({ email: [ERROR_MESSAGES.EMAIL_ALREADY_REGISTERED] });
    }

    if (existing?.deletedAt) {
      return this.reactivateDeletedAccount(existing, dto);
    }

    const customerRole = await Role.findOne({ where: { name: ROLES.CUSTOMER } });
    if (!customerRole) {
      throw new AppError('Default role not found', 500, ERROR_CODES.CONFIG_ERROR);
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);

    const user = await sequelize.transaction(async (transaction) => {
      const created = await User.create(
        {
          email: dto.email,
          passwordHash,
          mustChangePassword: false,
          inviteRevokedAt: null,
          name: dto.name,
          phone: dto.phone ?? null,
          status: USER_STATUS.ACTIVE,
          roleId: customerRole.id,
          vendorId: null,
          emailVerified: false,
          emailMarketingConsent: false,
          emailSuppressed: false,
          avatarUrl: null,
        },
        { transaction },
      );
      await stageCreationIntent(created, 'verification', transaction);
      return created;
    });

    return {
      user: { id: user.id, email: user.email, name: user.name },
      requiresVerification: true,
    };
  }

  /**
   * Soft-deleted email registering again → restore the same row (keep role/vendor),
   * set a new password, drop old sessions, require re-verification. Blocked
   * accounts stay blocked.
   */
  private async reactivateDeletedAccount(deleted: User, dto: RegisterRequest): Promise<RegisterResult> {
    if (deleted.status === USER_STATUS.BLOCKED) {
      throw new ForbiddenError(ERROR_MESSAGES.ACCOUNT_BLOCKED);
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);

    const user = await sequelize.transaction(async (t) => {
      const current = await repo.findByEmailIncludingDeleted(dto.email, { transaction: t, lock: { level: t.LOCK.UPDATE, of: User } });
      if (!current?.deletedAt || current.status === USER_STATUS.BLOCKED)
        throw new ValidationError({ email: [ERROR_MESSAGES.EMAIL_ALREADY_REGISTERED] });
      const deleted = current;
      const roleId = await restorationRoleId(deleted, t);
      await deleted.restore({ transaction: t });
      await deleted.update(
        {
          passwordHash,
          roleId,
          mustChangePassword: false,
          inviteRevokedAt: null,
          name: dto.name,
          phone: dto.phone !== undefined ? dto.phone : deleted.phone,
          status: USER_STATUS.ACTIVE,
          emailVerified: false,
          credentialVersion: (deleted.credentialVersion ?? 0) + 1,
          sessionVersion: (deleted.sessionVersion ?? 0) + 1,
          emailVerificationVersion: (deleted.emailVerificationVersion ?? 0) + 1,
          deletedBy: null,
        },
        { transaction: t },
      );
      await repo.deleteRefreshTokensByUser(deleted.id, { transaction: t });
      await stageCreationIntent(deleted, 'verification', t);
      t.afterCommit(() => invalidateBlockedUserCache(deleted.id));
      return deleted;
    });

    logger.info('Reactivated soft-deleted account on register', {
      userId: user.id,
      role: user.vendorId ? ROLES.VENDOR_OWNER : ROLES.CUSTOMER,
    });

    return {
      user: { id: user.id, email: user.email, name: user.name },
      requiresVerification: true,
    };
  }

  async login(dto: LoginRequest, meta: SessionDeviceMeta = {}): Promise<LoginSuccess> {
    const user = await repo.findByEmail(dto.email);
    if (!user) {
      // Deliberately NOT field-keyed (unlike most ValidationErrors here): this
      // fires for both "no such account" and "wrong password", and keying it
      // to `email` would let an attacker distinguish which one was wrong by
      // watching which field lights up. Same generic message, same status,
      // same (lack of a) field either way — rendered as one form-level notice.
      throw new AppError(ERROR_MESSAGES.INVALID_CREDENTIALS, 422, ERROR_CODES.INVALID_CREDENTIALS);
    }

    if (user.status === USER_STATUS.BLOCKED) {
      throw new ForbiddenError(ERROR_MESSAGES.ACCOUNT_BLOCKED);
    }

    if (!user.emailVerified) {
      throw new AppError(ERROR_MESSAGES.EMAIL_NOT_VERIFIED, 403, ERROR_CODES.EMAIL_NOT_VERIFIED);
    }

    if (!user.passwordHash) {
      throw new ValidationError({
        email: [user.googleId ? ERROR_MESSAGES.OAUTH_PASSWORD_ACCOUNT : ERROR_MESSAGES.ACCOUNT_PASSWORD_NOT_SET],
      });
    }

    const valid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!valid) {
      // Deliberately NOT field-keyed (unlike most ValidationErrors here): this
      // fires for both "no such account" and "wrong password", and keying it
      // to `email` would let an attacker distinguish which one was wrong by
      // watching which field lights up. Same generic message, same status,
      // same (lack of a) field either way — rendered as one form-level notice.
      throw new AppError(ERROR_MESSAGES.INVALID_CREDENTIALS, 422, ERROR_CODES.INVALID_CREDENTIALS);
    }

    return this.issueSession(user, meta);
  }

  async requestLoginOtp(email: string): Promise<void> {
    await otpService.requestLoginCode(email);
  }

  async loginWithOtp(email: string, code: string, meta: SessionDeviceMeta = {}): Promise<LoginSuccess> {
    const user = await otpService.verifyLoginCode(email, code);
    return this.issueSession(user, meta);
  }

  /** Used by Google OAuth after resolving the user row. */
  async issueSessionFromUser(user: User, meta: SessionDeviceMeta = {}): Promise<LoginSuccess> {
    return this.issueSession(user, meta);
  }

  private async issueSession(user: User, meta: SessionDeviceMeta): Promise<LoginSuccess> {
    await assertSellerMaySignIn(user.vendorId);
    const tokens = await generateTokens(user, meta);
    void recordLoginDevice(user, meta);
    const roleName = roleNameOf(user);
    const permissions = await resolvePermissionsForUser({ roleId: user.roleId, role: { name: roleName } });
    const vendorStatus = await resolveVendorStatus(user.vendorId);
    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: roleName,
        vendorId: user.vendorId,
        vendorStatus,
        permissions,
        mustChangePassword: Boolean(user.mustChangePassword),
      },
      ...tokens,
    };
  }

  async refreshToken(rawToken: string, meta: SessionDeviceMeta = {}) {
    const tokenHash = hashToken(rawToken);
    let token = await repo.findRefreshToken(tokenHash);

    if (!token) {
      const graceFamily = await readRefreshGraceFamily(tokenHash);
      if (graceFamily) {
        token = await repo.findLatestRefreshTokenByFamily(graceFamily);
      }
    }

    if (!token) {
      throw new AppError(ERROR_MESSAGES.INVALID_TOKEN, 401, ERROR_CODES.INVALID_REFRESH_TOKEN);
    }

    if (token.expiresAt < new Date()) {
      throw new AppError('Refresh token expired', 401, ERROR_CODES.REFRESH_TOKEN_EXPIRED);
    }

    await markRefreshGrace(tokenHash, token.family);
    await repo.deleteRefreshToken(tokenHash);

    const user = await User.findByPk(token.userId, {
      include: [{ model: Role, as: 'role' }],
    });
    if (!user || user.status === USER_STATUS.BLOCKED) {
      throw new AppError(ERROR_MESSAGES.USER_NOT_FOUND_OR_BLOCKED, 401, ERROR_CODES.UNAUTHORIZED);
    }
    await assertSellerMaySignIn(user.vendorId, 401);

    return generateTokens(user, {
      family: token.family,
      userAgent: meta.userAgent ?? token.userAgent,
      ipAddress: meta.ipAddress ?? token.ipAddress,
    });
  }

  async logout(rawToken: string) {
    const tokenHash = hashToken(rawToken);
    await repo.deleteRefreshToken(tokenHash);
  }

  async listSessions(userId: string, currentRawToken?: string | null) {
    const tokens = await repo.listRefreshTokensByUser(userId);
    let currentFamily: string | null = null;
    if (currentRawToken) {
      const current = await repo.findRefreshToken(hashToken(currentRawToken));
      currentFamily = current?.family ?? null;
    }

    const byFamily = new Map<string, (typeof tokens)[number]>();
    for (const token of tokens) {
      if (!byFamily.has(token.family)) {
        byFamily.set(token.family, token);
      }
    }

    return [...byFamily.values()].map((token) => serializeSession(token, currentFamily));
  }

  async revokeSession(userId: string, family: string) {
    await repo.deleteRefreshTokensByFamily(userId, family);
  }

  async revokeOtherSessions(userId: string, currentRawToken: string) {
    const current = await repo.findRefreshToken(hashToken(currentRawToken));
    if (!current || current.userId !== userId) {
      throw new ValidationError({ session: ['Current session not found'] });
    }
    await repo.deleteRefreshTokensExceptFamily(userId, current.family);
  }

  async forgotPassword(email: string) {
    const user = await repo.findByEmail(email);
    if (!user) {
      logger.info('Password reset requested for an unavailable account');
      return;
    }

    if (user.status === USER_STATUS.BLOCKED) {
      logger.info('Password reset requested for an unavailable account');
      return;
    }

    await scheduleCredentialMail(user.id, 'reset').catch(() =>
      logger.warn('Public credential request could not persist its intent', { userId: user.id, action: 'reset' }),
    );
    logger.info('Password reset requested', { userId: user.id, role: roleNameOf(user) });
  }

  /**
   * Click-only by design: the signed, time-limited token IS the proof of
   * mailbox ownership — it doesn't need an active session behind it too.
   * Someone can (and often will) verify from a different device/browser
   * than the one they registered on.
   */
  async verifyEmail(token: string): Promise<{ verified: boolean }> {
    let decoded: { sub: string; purpose: string; version?: number };
    try {
      decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }) as { sub: string; purpose: string; version?: number };
    } catch {
      throw new ValidationError({ token: ['Invalid or expired verification token'] });
    }
    if (decoded.purpose !== 'email-verify-v2') {
      throw new ValidationError({ token: ['Invalid token purpose'] });
    }

    await sequelize.transaction(async (transaction) => {
      const user = await repo.findById(decoded.sub, { transaction, lock: transaction.LOCK.UPDATE });
      if (!user) throw new NotFoundError('User');
      if (decoded.version !== (user.emailVerificationVersion ?? 0) || user.status !== USER_STATUS.ACTIVE)
        throw new ValidationError({ token: ['Invalid or expired verification token'] });
      if (!user.emailVerified) {
        await user.update({ emailVerified: true }, { transaction });
        await stageCreationIntent(user, 'welcome', transaction);
      }
    });

    return { verified: true };
  }

  async resendEmailVerification(userId: string): Promise<{ sent: boolean; alreadyVerified: boolean }> {
    const user = await repo.findById(userId);
    if (!user) throw new NotFoundError('User');

    if (user.emailVerified) {
      return { sent: false, alreadyVerified: true };
    }

    await scheduleCredentialMail(user.id, 'verification');
    return { sent: true, alreadyVerified: false };
  }

  /**
   * Unauthenticated counterpart of `resendEmailVerification` — a user who
   * can't log in yet (email not verified) has no session to call the
   * authenticated version with, so they need an email-only path to get a
   * fresh link.
   */
  async resendEmailVerificationByEmail(email: string): Promise<{ sent: boolean; alreadyVerified: boolean }> {
    // One reply for every email: it must not reveal whether an account exists or is verified.
    const user = await repo.findByEmail(email);
    if (!user || user.status === USER_STATUS.BLOCKED || user.emailVerified) return { sent: true, alreadyVerified: false };

    await scheduleCredentialMail(user.id, 'verification').catch(() =>
      logger.warn('Public credential request could not persist its intent', { userId: user.id, action: 'verification' }),
    );
    return { sent: true, alreadyVerified: false };
  }

  async resetPassword(resetToken: string, password: string) {
    await resetCredential(resetToken, password);
  }

  async changePassword(userId: string, currentPassword: string, password: string) {
    const user = await changeCredential(userId, currentPassword, password);

    try {
      return { session: await this.issueSession(user, {}), signInRequired: false };
    } catch {
      return { session: null, signInRequired: true };
    }
  }

  /**
   * Issues a short-lived, non-renewable access token impersonating `targetUserId`,
   * for support diagnostics. No refresh token is issued — the session cannot
   * silently outlive its 30-minute window. Every audit-logged action taken while
   * this token is active is attributed back to `actingAdminId` via the request
   * context (see `logAudit` in the audit module), not just this initiating call.
   */
  async impersonateUser(actingAdmin: { id: string; role?: { name: string } } | string, targetUserId: string): Promise<ImpersonationResult> {
    const actingAdminId = typeof actingAdmin === 'string' ? actingAdmin : actingAdmin.id;
    if (actingAdminId === targetUserId) {
      throw new ValidationError({ userId: ['You cannot impersonate your own account'] });
    }

    const target = await User.findByPk(targetUserId, { include: [{ model: Role, as: 'role' }] });
    if (!target) {
      throw new NotFoundError('User');
    }

    const roleName = roleNameOf(target);
    if (roleName === ROLES.SUPER_ADMIN) {
      throw new ForbiddenError('Super admin accounts cannot be impersonated');
    }
    await assertSellerMaySignIn(target.vendorId);

    let actingAdminRoleName: string | undefined = typeof actingAdmin !== 'string' ? actingAdmin.role?.name : undefined;
    if (!actingAdminRoleName) {
      const actingUser = await User.findByPk(actingAdminId, { include: [{ model: Role, as: 'role' }] });
      actingAdminRoleName = actingUser ? roleNameOf(actingUser) : undefined;
    }

    if (actingAdminRoleName !== ROLES.SUPER_ADMIN) {
      throw new ForbiddenError('Only the super admin can impersonate an account');
    }

    const payload: JwtPayload = {
      sub: target.id,
      email: target.email,
      roleId: target.roleId,
      vendorId: target.vendorId,
      roleName,
      impersonatedBy: actingAdminId,
    };
    const accessToken = jwt.sign(payload, env.JWT_SECRET, {
      expiresIn: IMPERSONATION_TOKEN_EXPIRY,
    } as jwt.SignOptions);

    const permissions = await resolvePermissionsForUser({ roleId: target.roleId, role: { name: roleName } });

    await logAudit({
      actorId: actingAdminId,
      action: 'IMPERSONATION_STARTED',
      entityType: 'User',
      entityId: target.id,
      metadata: { targetEmail: target.email },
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
}

export const authService = new AuthService();
