import type { Transaction } from 'sequelize';
import type { Order } from '@database/models/order.model';
import { promotionalHistory } from './walletBalances';
import { acquireUserWalletLock } from './walletLedgerLock';
import { settingsService } from '@modules/settings/settings.service';
import type { WalletLedger } from '@database/models/walletLedger.model';
import { fromPaise, toPaise } from '@modules/pricing/money';

/** TTL from settings; null when expiry is disabled. */
export async function promotionalCreditExpiryDate(): Promise<Date | null> {
  const settings = await settingsService.getPlatformSettings();
  const ttlDays = Number(settings.promotionalPointsTtlDays ?? 0);
  if (ttlDays <= 0) return null;
  const expires = new Date();
  expires.setDate(expires.getDate() + ttlDays);
  return expires;
}

type Entry = Pick<WalletLedger, 'type' | 'amount' | 'pointSource' | 'pointSourceBreakdown' | 'expiresAt'>
  & Partial<Pick<WalletLedger, 'referenceType' | 'referenceId'>>;

/**
 * Expiring points are spent first. For any cutoff the lots due by then
 * precede every later lot, but only after the credit actually exists.
 */
export function promotionalExpiryDebitAmount(rows: readonly Entry[], cutoff: Date): number {
  return fromPaise(promotionUsage(rows, cutoff).due);
}

// Track an individual grant only when reconciling a return. Debits use the
// earliest expiry first and consume equal-expiry credits in issuance order.
function promotionUsage(rows: readonly Entry[], cutoff: Date, grant?: Entry) {
  let ahead = 0;
  let outstanding = 0;
  let expired = 0;
  let promotional = 0;
  let due = 0;
  for (const row of rows) {
    const amount = toPaise(Number(row.amount));
    if (row.type === 'CREDIT') {
      if (row.pointSource === 'PURCHASED') continue;
      promotional += amount;
      if (row.expiresAt && row.expiresAt <= cutoff) {
        if (row === grant) {
          ahead = due;
          outstanding = amount;
        } else if (outstanding && row.expiresAt < cutoff) {
          ahead += amount;
        }
        due += amount;
      }
    } else {
      const spent = row.pointSourceBreakdown
        ? toPaise(Number(row.pointSourceBreakdown.promotional ?? 0))
        : Math.min(promotional, amount);
      if (outstanding) {
        const used = Math.min(outstanding, Math.max(0, spent - ahead));
        ahead = Math.max(0, ahead - spent);
        outstanding -= used;
        if (row.referenceType === 'EXPIRY') expired += used;
      }
      promotional = Math.max(0, promotional - spent);
      due = Math.max(0, due - spent);
    }
  }
  return { due: Math.min(due, promotional), expired };
}

export function expiredCashbackPaise(rows: readonly Entry[], orderId: string): number {
  const grant = rows.find(row => row.type === 'CREDIT' && row.referenceType === 'CASHBACK' && row.referenceId === orderId);
  return grant?.expiresAt ? promotionUsage(rows, grant.expiresAt, grant).expired : 0;
}

/** Expiry debits already removed part of this grant. Spending still counts as a benefit. */
export async function recoverableCashbackPaise(order: Order, transaction?: Transaction): Promise<number> {
  const remaining = toPaise(Number(order.pendingCashbackAmount ?? 0));
  if (!order.cashbackCreditedAt || remaining <= 0) return 0;
  if (transaction) await acquireUserWalletLock(order.userId, transaction);
  const rows = await promotionalHistory(order.userId, transaction);
  return Math.max(0, remaining - expiredCashbackPaise(rows, order.id));
}
