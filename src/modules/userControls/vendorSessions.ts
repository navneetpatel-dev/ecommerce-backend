import { Op } from 'sequelize';
import { RefreshToken } from '@database/models/refreshToken.model';
import { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { ForbiddenError, NotFoundError } from '@core/errors';
import { findVendorOwnerUserId } from '@modules/notifications/orderNotifications';
import { describeDevice } from '@modules/auth/loginDevices';
import { forcePasswordReset, revokeUserSession, type SessionView } from './userSessions';
import type { ForcePasswordResetRequest } from './userControls.dto';

type Actor = { id: string };

async function assertVendor(vendorId: string): Promise<void> {
  if (!(await Vendor.findByPk(vendorId, { attributes: ['id'] }))) throw new NotFoundError('Vendor');
}

export type VendorSessionView = SessionView & { userId: string; userName: string };

/** Where the store's logins are signed in: every user linked to it, one row per session. */
export async function listVendorSessions(vendorId: string): Promise<VendorSessionView[]> {
  await assertVendor(vendorId);
  const users = await User.findAll({ where: { vendorId }, attributes: ['id', 'name'] });
  if (!users.length) return [];
  const names = new Map(users.map((u) => [u.id, u.name]));
  const tokens = await RefreshToken.findAll({
    where: { userId: { [Op.in]: users.map((u) => u.id) }, expiresAt: { [Op.gt]: new Date() } },
    order: [['createdAt', 'DESC']],
  });
  const seen = new Set<string>();
  const rows: VendorSessionView[] = [];
  for (const token of tokens) {
    if (seen.has(token.family)) continue;
    seen.add(token.family);
    rows.push({
      family: token.family,
      userId: token.userId,
      userName: names.get(token.userId) ?? '',
      device: describeDevice(token.userAgent),
      ipAddress: token.ipAddress,
      signedInAt: token.createdAt,
      lastUsedAt: token.lastUsedAt,
      expiresAt: token.expiresAt,
    });
  }
  return rows;
}

/** Ends one session of one of the store's logins. The family must belong to this store. */
export async function revokeVendorSession(vendorId: string, family: string, actor: Actor): Promise<void> {
  await assertVendor(vendorId);
  const token = await RefreshToken.findOne({ where: { family }, attributes: ['userId'] });
  const owner = token ? await User.findByPk(token.userId, { attributes: ['id', 'vendorId'] }) : null;
  if (!token || !owner || owner.vendorId !== vendorId) throw new NotFoundError('Session');
  if (owner.id === actor.id) throw new ForbiddenError('Use your own sign-out for your own account');
  await revokeUserSession(owner.id, family, actor);
}

/** A reset for a store is a reset of its owner's login. */
export async function forcePasswordResetVendor(vendorId: string, request: ForcePasswordResetRequest, actor: Actor): Promise<{ mode: string }> {
  await assertVendor(vendorId);
  const ownerId = await findVendorOwnerUserId(vendorId);
  if (!ownerId) throw new NotFoundError('Store owner');
  return forcePasswordReset(ownerId, request, actor);
}
