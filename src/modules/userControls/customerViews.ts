import { z } from 'zod';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { SupportTicket } from '@database/models/supportTicket.model';
import { User } from '@database/models/user.model';
import { NotFoundError } from '@core/errors';
import { buildPaginationMeta, paginationOffset, pageLimitQuerySchema, type PaginationMeta } from '@core/http/pagination';
import { walletService } from '@modules/wallet/wallet.service';
import { WALLET_POINT_SOURCE } from '@core/constants/statuses';
import { walletAdminService } from '@modules/wallet/wallet.admin.service';
import { assertCustomerVisible } from './adminTarget';
import { adminReason } from './userControls.dto';

export const CustomerListQuerySchema = pageLimitQuerySchema.strict();
type Page = { page: number; limit: number };
type Paged<T> = { items: T[]; pagination: PaginationMeta };
export type ReturnLine = { id: string; subOrderId: string; status: string; reasonCode: string; refundStatus: string; refundAmount: number | null; createdAt: Date };
export type TicketLine = { id: string; ticketNumber: string; subject: string; category: string; priority: string | undefined; status: string | undefined; createdAt: Date };

async function visibleCustomer(userId: string): Promise<void> {
  if (!(await User.findByPk(userId, { attributes: ['id'] }))) throw new NotFoundError('User');
  await assertCustomerVisible(userId);
}

/** The customer's returns, newest first. Read only. */
export async function customerReturns(userId: string, { page, limit }: Page): Promise<Paged<ReturnLine>> {
  await visibleCustomer(userId);
  const { rows, count } = await ReturnRequest.findAndCountAll({
    where: { userId },
    attributes: ['id', 'subOrderId', 'status', 'reasonCode', 'refundStatus', 'refundAmount', 'createdAt'],
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    limit,
    offset: paginationOffset(page, limit),
  });
  return {
    items: rows.map((row) => ({ id: row.id, subOrderId: row.subOrderId, status: row.status, reasonCode: row.reasonCode, refundStatus: String(row.refundStatus), refundAmount: row.refundAmount === null ? null : Number(row.refundAmount), createdAt: row.createdAt })),
    pagination: buildPaginationMeta(count, page, limit),
  };
}

/** The customer's support tickets, newest first. Read only. */
export async function customerTickets(userId: string, { page, limit }: Page): Promise<Paged<TicketLine>> {
  await visibleCustomer(userId);
  const { rows, count } = await SupportTicket.findAndCountAll({
    where: { customerId: userId },
    attributes: ['id', 'ticketNumber', 'subject', 'category', 'priority', 'status', 'createdAt'],
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    limit,
    offset: paginationOffset(page, limit),
  });
  return {
    items: rows.map((row) => ({ id: row.id, ticketNumber: row.ticketNumber, subject: row.subject, category: row.category, priority: row.priority, status: row.status, createdAt: row.createdAt })),
    pagination: buildPaginationMeta(count, page, limit),
  };
}

/** The wallet: what is owed to the customer now, split into bought and promotional points, and the ledger. */
export async function customerWallet(userId: string, { page, limit }: Page) {
  await visibleCustomer(userId);
  const [balance, sources, ledger] = await Promise.all([
    walletService.getBalance(userId),
    walletService.getPointSourceBalances(userId),
    walletService.listTransactionsView(userId, { page, limit }),
  ]);
  return { balance, purchasedBalance: sources.purchased, promotionalBalance: sources.promotional, transactions: ledger.transactions, pagination: ledger.pagination };
}

/**
 * Why the balance is being changed: a fixed list, so adjustments can be counted by cause. The code is
 * kept in the ledger text beside the admin's own note.
 */
export const ADJUSTMENT_REASONS = {
  GOODWILL: 'Goodwill',
  REFUND_CORRECTION: 'Refund correction',
  ORDER_ISSUE: 'Order issue',
  PROMOTION: 'Promotion',
  FRAUD_REVERSAL: 'Fraud reversal',
  DUPLICATE_CREDIT: 'Duplicate credit',
  OTHER: 'Other',
} as const;

export const AdjustBalanceSchema = z
  .object({
    /** WALLET moves bought money; CASHBACK moves promotional points. */
    kind: z.enum(['WALLET', 'CASHBACK']),
    direction: z.enum(['CREDIT', 'DEBIT']),
    amount: z.coerce.number().positive().max(100000),
    reasonCode: z.enum(Object.keys(ADJUSTMENT_REASONS) as [keyof typeof ADJUSTMENT_REASONS, ...Array<keyof typeof ADJUSTMENT_REASONS>]),
    note: adminReason,
  })
  .strict();
export type AdjustBalanceRequest = z.infer<typeof AdjustBalanceSchema>;

export async function adjustCustomerBalance(userId: string, data: AdjustBalanceRequest, actor: { id: string }) {
  await visibleCustomer(userId);
  const reason = `${ADJUSTMENT_REASONS[data.reasonCode]} - ${data.note}`.slice(0, 255);
  return walletAdminService.adjustWallet(userId, actor.id, {
    direction: data.direction,
    amount: data.amount,
    reason,
    pointSource: data.kind === 'CASHBACK' ? WALLET_POINT_SOURCE.PROMOTIONAL : WALLET_POINT_SOURCE.PURCHASED,
  });
}
