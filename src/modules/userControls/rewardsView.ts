import { Op } from 'sequelize';
import { assertCustomerVisible } from './adminTarget';
import { GiftCard } from '@database/models/giftCard.model';
import { Order } from '@database/models/order.model';
import { User } from '@database/models/user.model';
import { NotFoundError } from '@core/errors';

const LIMIT = 20;

/** Gift card codes spend like cash, so an admin sees the end of one, never all of it. */
export const maskCode = (code: string): string => (code.length <= 4 ? '****' : `${'*'.repeat(Math.max(4, code.length - 4))}${code.slice(-4)}`);

export interface CashbackView {
  /** Rupees promised on orders not yet delivered and credited. */
  pendingTotal: number;
  orders: Array<{ orderId: string; status: string; pending: number; creditedAt: Date | null; createdAt: Date }>;
}

/** Cashback earned on this customer's orders: what is still to be credited, and what already was. Read only. */
export async function cashbackView(userId: string): Promise<CashbackView> {
  if (!(await User.findByPk(userId, { attributes: ['id'] }))) throw new NotFoundError('User');
  await assertCustomerVisible(userId);
  const rows = await Order.findAll({
    where: { userId, pendingCashbackAmount: { [Op.gt]: 0 } },
    attributes: ['id', 'status', 'pendingCashbackAmount', 'cashbackCreditedAt', 'createdAt'],
    order: [['createdAt', 'DESC']],
    limit: LIMIT,
  });
  const pendingTotal = rows.filter((row) => !row.cashbackCreditedAt && row.status !== 'CANCELLED').reduce((sum, row) => sum + Number(row.pendingCashbackAmount), 0);
  return {
    pendingTotal: Math.round(pendingTotal * 100) / 100,
    orders: rows.map((row) => ({ orderId: row.id, status: row.status, pending: Number(row.pendingCashbackAmount), creditedAt: row.cashbackCreditedAt, createdAt: row.createdAt })),
  };
}

export interface GiftCardLine {
  id: string;
  codeMasked: string;
  amount: number;
  status: string;
  counterparty: string | null;
  createdAt: Date;
  redeemedAt: Date | null;
  expiresAt: Date | null;
}

export interface GiftCardsView {
  purchased: GiftCardLine[];
  redeemed: GiftCardLine[];
}

const line = (card: GiftCard, counterparty: string | null): GiftCardLine => ({
  id: card.id,
  codeMasked: maskCode(card.code),
  amount: Number(card.amount),
  status: card.status,
  counterparty,
  createdAt: card.createdAt,
  redeemedAt: card.redeemedAt,
  expiresAt: card.expiresAt,
});

/** Gift cards this customer bought, and ones they redeemed. Read only; codes are masked. */
export async function giftCardsView(userId: string): Promise<GiftCardsView> {
  if (!(await User.findByPk(userId, { attributes: ['id'] }))) throw new NotFoundError('User');
  await assertCustomerVisible(userId);
  const [bought, used] = await Promise.all([
    GiftCard.findAll({ where: { purchaserId: userId }, order: [['createdAt', 'DESC']], limit: LIMIT }),
    GiftCard.findAll({ where: { redeemedByUserId: userId }, order: [['redeemedAt', 'DESC']], limit: LIMIT }),
  ]);
  return { purchased: bought.map((card) => line(card, card.recipientEmail)), redeemed: used.map((card) => line(card, null)) };
}
