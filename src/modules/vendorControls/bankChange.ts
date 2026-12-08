import { buildPaginationMeta, paginationOffset, type PaginationMeta } from '@core/http/pagination';
import { z } from 'zod';
import { sequelize } from '@database/models';
import { Vendor } from '@database/models/vendor.model';
import { VendorBankChangeRequest } from '@database/models/vendorBankChangeRequest.model';
import { VENDOR_STATUS } from '@core/constants/statuses';
import { AppError } from '@core/errors/AppError';
import { NotFoundError, ValidationError } from '@core/errors';
import { ERROR_CODES } from '@core/constants/errors';
import { logAudit } from '@modules/audit/audit.service';
import { notificationsService } from '@modules/notifications/notifications.service';
import { findSuperAdminUserIds, findVendorOwnerUserId } from '@modules/notifications/orderNotifications';
import { validateBankDetailsChange, assertBankAccountReady } from '@modules/vendors/vendorBankDetails';
import { adminReason } from '@modules/userControls/userControls.dto';

const ACCOUNT_FIELDS = ['accountHolderName', 'bankName', 'accountNumber', 'ifscCode'] as const;

export const BankDecisionSchema = z.object({ note: adminReason.optional() }).strict();
export const BankRejectSchema = z.object({ note: adminReason }).strict();
export const BankRequestParamsSchema = z.object({ id: z.string().uuid(), requestId: z.string().uuid() }).strict();

type Details = Record<string, unknown>;

/** Only the end of an account number is ever shown outside the bank form: enough to tell two accounts apart. */
export function maskedAccount(details: Details | null | undefined): { holder: string | null; bank: string | null; accountEnding: string | null; ifsc: string | null } {
  const number = typeof details?.accountNumber === 'string' ? details.accountNumber : '';
  return {
    holder: (details?.accountHolderName as string | undefined) ?? null,
    bank: (details?.bankName as string | undefined) ?? null,
    accountEnding: number ? number.slice(-4) : null,
    ifsc: (details?.ifscCode as string | undefined) ?? null,
  };
}

const hasAccount = (details: Details | null | undefined) => ACCOUNT_FIELDS.some((key) => Boolean(details?.[key]));
const accountChanged = (next: Details, stored: Details) => ACCOUNT_FIELDS.some((key) => key in next && next[key] !== stored[key]);

/**
 * A store that is already selling cannot move its payouts to a different bank account by itself: the new
 * account waits for a Super Admin, and payouts keep going to the old one. Returns the update with the account
 * taken out when it was held, so the rest of the save goes through as usual.
 */
export async function holdBankChange<T extends { bankDetails?: Details }>(vendorId: string | null | undefined, data: T, requestedBy: string): Promise<{ rest: T; pending: boolean }> {
  if (!vendorId || data.bankDetails === undefined) return { rest: data, pending: false };
  const vendor = await Vendor.findByPk(vendorId, { attributes: ['id', 'status', 'bankDetails', 'businessName'] });
  const stored = (vendor?.bankDetails ?? {}) as Details;
  const selling = vendor?.status === VENDOR_STATUS.APPROVED || vendor?.status === VENDOR_STATUS.SUSPENDED;
  if (!vendor || !selling || !hasAccount(stored) || !accountChanged(data.bankDetails, stored)) return { rest: data, pending: false };

  const merged = validateBankDetailsChange(data.bankDetails, stored);
  const requested = Object.fromEntries(ACCOUNT_FIELDS.filter((key) => merged[key] !== undefined).map((key) => [key, merged[key]]));
  await sequelize.transaction(async (t) => {
    await VendorBankChangeRequest.update({ status: 'SUPERSEDED' }, { where: { vendorId, status: 'PENDING' }, transaction: t });
    await VendorBankChangeRequest.create({ vendorId, newBankDetails: requested, status: 'PENDING', requestedBy }, { transaction: t });
    await logAudit({
      actorId: requestedBy,
      action: 'VENDOR_BANK_CHANGE_REQUESTED',
      entityType: 'Vendor',
      entityId: vendorId,
      metadata: { vendorId, before: maskedAccount(stored), after: maskedAccount(requested) },
      transaction: t,
    });
  });
  const { bankDetails: _held, ...rest } = data;
  void notifyRequested(vendorId, vendor.businessName, requestedBy);
  return { rest: rest as unknown as T, pending: true };
}

async function notifyRequested(vendorId: string, businessName: string, requestedBy: string): Promise<void> {
  await notificationsService.enqueue({ userId: requestedBy, type: 'VENDOR_BANK_CHANGE_RECEIVED', referenceType: 'Vendor', referenceId: `${vendorId}:bank:${Date.now()}`, templateData: { businessName } }).catch(() => undefined);
  for (const adminId of await findSuperAdminUserIds(10)) {
    await notificationsService
      .enqueue({ userId: adminId, type: 'ADMIN_VENDOR_BANK_CHANGE_PENDING', referenceType: 'Vendor', referenceId: `${vendorId}:bank:${adminId}:${Date.now()}`, templateData: { businessName } })
      .catch(() => undefined);
  }
}

/** True while a new payout account is waiting for a Super Admin. The store sees a notice, never the proposed account. */
export async function hasPendingBankChange(vendorId: string | null | undefined): Promise<boolean> {
  if (!vendorId) return false;
  return (await VendorBankChangeRequest.count({ where: { vendorId, status: 'PENDING' } })) > 0;
}

export type BankChangeView = {
  id: string;
  status: string;
  requestedAt: Date;
  decidedAt: Date | null;
  decisionNote: string | null;
  proposed: ReturnType<typeof maskedAccount>;
};

/** The store's current account (masked) and its requests, newest first. */
export async function listBankChanges(
  vendorId: string,
  { page, limit }: { page: number; limit: number },
): Promise<{ current: ReturnType<typeof maskedAccount>; requests: BankChangeView[]; pagination: PaginationMeta }> {
  const vendor = await Vendor.findByPk(vendorId, { attributes: ['id', 'bankDetails'] });
  if (!vendor) throw new NotFoundError('Vendor');
  // A new request can only be made once the last is decided, so a pending one is always on the first page.
  const { rows, count } = await VendorBankChangeRequest.findAndCountAll({
    where: { vendorId },
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    limit,
    offset: paginationOffset(page, limit),
  });
  return {
    current: maskedAccount(vendor.bankDetails as Details),
    requests: rows.map((row) => ({ id: row.id, status: row.status, requestedAt: row.createdAt, decidedAt: row.decidedAt ?? null, decisionNote: row.decisionNote ?? null, proposed: maskedAccount(row.newBankDetails) })),
    pagination: buildPaginationMeta(count, page, limit),
  };
}

async function decide(vendorId: string, requestId: string, decision: 'APPROVED' | 'REJECTED', note: string | undefined, actorId: string): Promise<void> {
  const outcome = await sequelize.transaction(async (t) => {
    const request = await VendorBankChangeRequest.findOne({ where: { id: requestId, vendorId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!request) throw new NotFoundError('Bank details request');
    if (request.status !== 'PENDING') throw new AppError('This request has already been decided', 409, ERROR_CODES.ACCOUNT_STATUS_UNCHANGED);
    const vendor = await Vendor.findByPk(vendorId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!vendor) throw new NotFoundError('Vendor');
    const before = maskedAccount(vendor.bankDetails as Details);
    if (decision === 'APPROVED') {
      // Checked again now: the rules may have changed since the request was made.
      let next: Details;
      try {
        next = assertBankAccountReady({ ...(vendor.bankDetails as Details), ...request.newBankDetails });
      } catch {
        throw new ValidationError('These bank details are no longer valid. Reject the request and ask for them again.');
      }
      await vendor.update({ bankDetails: next }, { transaction: t });
    }
    await request.update({ status: decision, decidedBy: actorId, decidedAt: new Date(), decisionNote: note ?? null }, { transaction: t });
    await logAudit({
      actorId,
      action: decision === 'APPROVED' ? 'VENDOR_BANK_CHANGE_APPROVED' : 'VENDOR_BANK_CHANGE_REJECTED',
      entityType: 'Vendor',
      entityId: vendorId,
      metadata: { vendorId, requestId, before, after: decision === 'APPROVED' ? maskedAccount(request.newBankDetails) : before, ...(note ? { note } : {}) },
      transaction: t,
    });
    return { businessName: vendor.businessName, requestedBy: request.requestedBy };
  });
  const recipient = outcome.requestedBy ?? (await findVendorOwnerUserId(vendorId));
  if (recipient) {
    void notificationsService
      .enqueue({
        userId: recipient,
        type: 'VENDOR_BANK_CHANGE_DECISION',
        referenceType: 'Vendor',
        referenceId: `${requestId}:${decision}`,
        templateData: {
          businessName: outcome.businessName,
          decision: decision === 'APPROVED' ? 'approved' : 'not approved',
          noteSuffix: note ? ` ${note}` : '',
          nextStep: decision === 'APPROVED' ? 'Payouts now go to the new account.' : 'Payouts keep going to the account already on file. You can send new details from your shop settings.',
        },
      })
      .catch(() => undefined);
  }
}

export const approveBankChange = (vendorId: string, requestId: string, note: string | undefined, actorId: string) => decide(vendorId, requestId, 'APPROVED', note, actorId);
export const rejectBankChange = (vendorId: string, requestId: string, note: string, actorId: string) => decide(vendorId, requestId, 'REJECTED', note, actorId);
