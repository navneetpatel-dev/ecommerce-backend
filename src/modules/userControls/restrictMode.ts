import type { NextFunction, Request, Response } from 'express';
import { sequelize } from '@database/models';
import { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { ERROR_CODES } from '@core/constants/errors';
import { AppError } from '@core/errors/AppError';
import { NotFoundError } from '@core/errors';
import { logAudit } from '@modules/audit/audit.service';
import { notificationsService } from '@modules/notifications/notifications.service';
import { findVendorOwnerUserId } from '@modules/notifications/orderNotifications';
import { assertNotSuperAdmin } from './adminTarget';

export type RestrictTarget = 'USER' | 'VENDOR';
type Actor = { id: string };

/** What each kind of account loses while restricted, in the words the person is emailed. */
const LIMITS: Record<RestrictTarget, { off: string; on: string }> = {
  USER: { off: 'checking out and posting new reviews or questions', on: 'check out and post reviews and questions' },
  VENDOR: { off: 'listing new products', on: 'list new products' },
};

type Restrictable = { restrictedAt: Date | null; restrictedReason: string | null; restrictedBy: string | null };

const load = (type: RestrictTarget, id: string, transaction: import('sequelize').Transaction) =>
  type === 'USER'
    ? User.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE })
    : Vendor.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });

/** Who is emailed: the customer themselves, or the store's owner. */
async function recipientOf(type: RestrictTarget, id: string): Promise<string | null> {
  return type === 'USER' ? id : findVendorOwnerUserId(id);
}

/**
 * Restrict mode: the person keeps signing in and seeing their history, and everything already in
 * progress carries on, but starting anything new (a purchase, a review, a listing) is refused by the API.
 * The person is told by email, with the reason.
 */
export async function setRestriction(type: RestrictTarget, id: string, reason: string, actor: Actor): Promise<void> {
  await sequelize.transaction(async (t) => {
    if (type === 'USER') await assertNotSuperAdmin(id, t);
    const row = (await load(type, id, t)) as (Restrictable & { update: (v: object, o: object) => Promise<unknown> }) | null;
    if (!row) throw new NotFoundError(type === 'USER' ? 'User' : 'Vendor');
    if (row.restrictedAt) throw new AppError('This account is already restricted', 409, ERROR_CODES.ACCOUNT_STATUS_UNCHANGED);
    const restrictedAt = new Date();
    await row.update({ restrictedAt, restrictedReason: reason, restrictedBy: actor.id }, { transaction: t });
    await logAudit({
      actorId: actor.id,
      action: type === 'USER' ? 'USER_RESTRICTED' : 'VENDOR_RESTRICTED',
      entityType: type === 'USER' ? 'User' : 'Vendor',
      entityId: id,
      metadata: { [type === 'USER' ? 'userId' : 'vendorId']: id, reason, before: { restricted: false }, after: { restricted: true } },
      transaction: t,
    });
    t.afterCommit(() => void notifyRestriction(type, id, 'ACCOUNT_RESTRICTED', reason));
  });
}

export async function liftRestriction(type: RestrictTarget, id: string, actor: Actor): Promise<void> {
  await sequelize.transaction(async (t) => {
    const row = (await load(type, id, t)) as (Restrictable & { update: (v: object, o: object) => Promise<unknown> }) | null;
    if (!row) throw new NotFoundError(type === 'USER' ? 'User' : 'Vendor');
    if (!row.restrictedAt) throw new AppError('This account is not restricted', 409, ERROR_CODES.ACCOUNT_STATUS_UNCHANGED);
    await row.update({ restrictedAt: null, restrictedReason: null, restrictedBy: null }, { transaction: t });
    await logAudit({
      actorId: actor.id,
      action: type === 'USER' ? 'USER_UNRESTRICTED' : 'VENDOR_UNRESTRICTED',
      entityType: type === 'USER' ? 'User' : 'Vendor',
      entityId: id,
      metadata: { [type === 'USER' ? 'userId' : 'vendorId']: id, before: { restricted: true }, after: { restricted: false } },
      transaction: t,
    });
    t.afterCommit(() => void notifyRestriction(type, id, 'ACCOUNT_RESTRICTION_LIFTED'));
  });
}

async function notifyRestriction(type: RestrictTarget, id: string, template: 'ACCOUNT_RESTRICTED' | 'ACCOUNT_RESTRICTION_LIFTED', reason?: string): Promise<void> {
  const userId = await recipientOf(type, id);
  if (!userId) return;
  const limits = LIMITS[type];
  await notificationsService
    .enqueue({
      userId,
      type: template,
      referenceType: type === 'USER' ? 'User' : 'Vendor',
      referenceId: `${id}:${template}:${Date.now()}`,
      templateData: { reasonSuffix: reason ? ` (${reason})` : '', limitedActions: template === 'ACCOUNT_RESTRICTED' ? limits.off : limits.on },
    })
    .catch(() => undefined);
}

const REFUSAL = 'This action is not available on your account right now. Please contact support if you need help.';

/**
 * Refuses starting something new (a purchase, a review, a listing) when the account, or the store it
 * belongs to, is restricted. The answer is deliberately plain: it never says why.
 */
export async function assertNotRestricted(req: Request, kind: 'customer' | 'vendor'): Promise<void> {
  const user = req.user;
  if (!user) return;
  const [account, store] = await Promise.all([
    User.findByPk(user.id, { attributes: ['restrictedAt'] }),
    kind === 'vendor' && user.vendorId ? Vendor.findByPk(user.vendorId, { attributes: ['restrictedAt'] }) : null,
  ]);
  if (account?.restrictedAt || store?.restrictedAt) throw new AppError(REFUSAL, 403, ERROR_CODES.ACCOUNT_RESTRICTED);
}

/** Route guard: `router.post('/', authenticate, blockWhenRestricted('customer'), …)`. */
export const blockWhenRestricted = (kind: 'customer' | 'vendor') => (req: Request, _res: Response, next: NextFunction) => {
  assertNotRestricted(req, kind).then(() => next(), next);
};
