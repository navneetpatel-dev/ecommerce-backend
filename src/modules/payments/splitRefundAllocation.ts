import { Op, type Transaction } from 'sequelize';
import { RETURN_TYPE } from '@core/constants/statuses';
import type { Order } from '@database/models/order.model';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { SubOrder } from '@database/models/subOrder.model';
import { toPaise } from '@modules/pricing/money';
import { isReversedPart } from '@modules/pricing/partReversal';
import { orderRazorpayPaidPaise, walletShareOfRefundPaise } from '@modules/pricing/refundSplit';
import { returnedForCancelledParts } from '@modules/wallet/walletOrderRollback';

/** The caller holds the order lock. Include reserved card refunds even before the bank confirms them. */
export async function allocateSplitRefund(order: Order, requested: number, transaction: Transaction) {
  const parts = await SubOrder.findAll({
    where: { orderId: order.id },
    attributes: ['id', 'status', 'cancelRefundAmountPaise'],
    transaction,
  });
  const returns = await ReturnRequest.findAll({
    where: {
      subOrderId: { [Op.in]: parts.map(part => part.id) },
      type: RETURN_TYPE.REFUND,
      refundAmount: { [Op.ne]: null },
    },
    attributes: ['walletRefundAmount', 'razorpayRefundAmount'],
    transaction,
  });
  const credits = await returnedForCancelledParts(order.id, transaction);
  let walletLeft = toPaise(Number(order.walletAmountUsed)) - toPaise(credits.promotional) - toPaise(credits.purchased);
  let cardLeft = orderRazorpayPaidPaise(order);
  for (const part of parts) {
    if (isReversedPart(part.status)) cardLeft -= Number(part.cancelRefundAmountPaise ?? 0);
  }
  for (const row of returns) {
    walletLeft -= toPaise(Number(row.walletRefundAmount));
    cardLeft -= toPaise(Number(row.razorpayRefundAmount));
  }
  // Rounding several shares independently can overdraw either source by a paisa.
  const walletCap = Math.max(0, walletLeft);
  const preferred = Math.min(walletCap, walletShareOfRefundPaise(order, requested));
  const card = Math.min(requested - preferred, Math.max(0, cardLeft));
  return { card, wallet: Math.min(walletCap, requested - card) };
}
