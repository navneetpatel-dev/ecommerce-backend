import { Op, type Transaction } from 'sequelize';
import { PAYMENT_METHOD, PAYMENT_STATUS, REFUND_STATUS, RETURN_TYPE } from '@core/constants/statuses';
import { Order } from '@database/models/order.model';
import { SubOrder } from '@database/models/subOrder.model';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { toPaise } from '@modules/pricing/money';
import { isReversedPart } from '@modules/pricing/partReversal';
import { returnedForCancelledParts } from '@modules/wallet/walletOrderRollback';
import { orderRazorpayPaidPaise } from '@modules/pricing/refundSplit';

/**
 * A delivered order can be fully refunded through a mix of returns, cancellations
 * and RTOs. The caller holds the order lock so whichever transfer finishes last
 * sees the other settlements. Keep fulfillment and cancellation status separate.
 */
export async function settleOrderWithReturns(order: Order, transaction: Transaction): Promise<void> {
  if (order.paymentMethod !== PAYMENT_METHOD.RAZORPAY || order.paymentStatus !== PAYMENT_STATUS.PAID) return;
  const charged = orderRazorpayPaidPaise(order);
  if (!charged) return;

  const parts = await SubOrder.findAll({
    where: { orderId: order.id },
    attributes: ['id', 'status', 'cancelRefundStatus', 'cancelRefundAmountPaise'],
    transaction,
  });
  const returns = await ReturnRequest.findAll({
    where: {
      subOrderId: { [Op.in]: parts.map(part => part.id) },
      type: RETURN_TYPE.REFUND,
      refundStatus: REFUND_STATUS.COMPLETED,
    },
    attributes: ['razorpayRefundAmount', 'walletRefundAmount'],
    transaction,
  });
  if (!returns.length) return;

  let card = 0;
  const credits = await returnedForCancelledParts(order.id, transaction);
  let wallet = toPaise(credits.promotional) + toPaise(credits.purchased);
  for (const part of parts) {
    if (!isReversedPart(part.status)) continue;
    const amount = Number(part.cancelRefundAmountPaise ?? 0);
    if (amount > 0 && part.cancelRefundStatus !== REFUND_STATUS.COMPLETED) return;
    card += amount;
  }
  for (const row of returns) {
    card += toPaise(Number(row.razorpayRefundAmount));
    wallet += toPaise(Number(row.walletRefundAmount));
  }
  if (card === charged && wallet === toPaise(Number(order.walletAmountUsed ?? 0))) {
    await order.update({ paymentStatus: PAYMENT_STATUS.REFUNDED }, { transaction });
  }
}
