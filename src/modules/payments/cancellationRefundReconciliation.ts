import { sequelize } from '@config/db';
import { Op } from 'sequelize';
import { razorpay } from '@config/razorpay';
import { PAYMENT_STATUS, REFUND_STATUS } from '@core/constants/statuses';
import { logger } from '@core/logger';
import { Order } from '@database/models/order.model';
import { SubOrder } from '@database/models/subOrder.model';
import { notifyCancelRefund } from './cancelRefundNotices';
import { verifyDelayedCancellationSuccess, markCancellationRefundFailed } from './orderCancelRefund';
import { markPartCardRefundProcessed } from './partCardRefund';
import { verifiedRefundStatus, type RefundLookup } from './razorpayRefund';

/** Webhooks and provider lookups share the same conditional transition and notification. */
export async function completeCancellationRefund(orderId: string, refundId: string, amount: number, subOrderId?: string) {
  // A worker can exit at any await. Persist the notice and the refund in the same
  // transaction so a retry never finds a completed refund with no notification.
  const settle = (cancelRefundStatus: string) => sequelize.transaction(async (transaction) => {
    if (subOrderId) {
      const changed = await markPartCardRefundProcessed({ orderId, subOrderId, refundId, cancelRefundStatus }, transaction);
      if (changed) {
        await notifyCancelRefund('processed', { orderId, subOrderId, reason: 'SUBORDER_CANCEL' }, amount, transaction);
      }
      return changed;
    }
    const [changed] = await Order.update(
      { paymentStatus: PAYMENT_STATUS.REFUNDED, cancelRefundStatus: REFUND_STATUS.COMPLETED },
      { transaction, where: { id: orderId, cancelRefundStatus, cancelRazorpayRefundId: refundId } },
    );
    if (changed) await notifyCancelRefund('processed', { orderId, reason: 'ORDER_CANCEL' }, amount, transaction);
    return Boolean(changed);
  });

  // Release locks before checking a late success with the provider.
  if (!await settle(REFUND_STATUS.INITIATED) && await verifyDelayedCancellationSuccess(orderId, refundId, amount, subOrderId)) {
    await settle(REFUND_STATUS.FAILED);
  }
}

type Transfer = {
  orderId: string;
  subOrderId?: string;
  paymentId?: string | null;
  refundId?: string | null;
  amount: number;
};

export async function reconcileCancellationRefund(
  transfer: Transfer,
  lookup?: RefundLookup,
) {
  const { orderId, subOrderId, paymentId, refundId, amount } = transfer;
  if (!paymentId || !refundId) return;
  const status = await verifiedRefundStatus(refundId, paymentId, amount, lookup);
  if (status === 'failed') {
    await markCancellationRefundFailed(refundId, orderId, subOrderId);
  } else if (status === 'processed') {
    await completeCancellationRefund(orderId, refundId, amount, subOrderId);
  }
}

/** Check accepted transfers after a webhook grace period. A lookup failure never authorizes a new payment. */
export async function reconcileCancellationRefunds(now = new Date()) {
  if (!razorpay) return;
  const overdue = {
    cancelRefundStatus: REFUND_STATUS.INITIATED,
    cancelRefundAmountPaise: { [Op.gt]: 0 },
    cancelRazorpayRefundId: { [Op.ne]: null },
    updatedAt: { [Op.lt]: new Date(now.getTime() - 30 * 60_000) },
  };
  const attributes = ['id', 'cancelRazorpayRefundId', 'cancelRefundAmountPaise'];
  for (const parts of [false, true]) {
    let cursor: string | undefined;
    for (;;) {
      const where = { ...overdue, ...(cursor ? { id: { [Op.gt]: cursor } } : {}) };
      const rows: (Order | SubOrder)[] = parts
        ? await SubOrder.findAll({
            where, attributes: [...attributes, 'orderId'], limit: 50, order: [['id', 'ASC']],
            include: [{ model: Order, as: 'order', attributes: ['razorpayPaymentId'] }],
          })
        : await Order.findAll({
            where, attributes: [...attributes, 'razorpayPaymentId'], limit: 50, order: [['id', 'ASC']],
          });
      for (const row of rows) {
        const part = parts ? row as SubOrder & { order?: Order } : undefined;
        try {
          await reconcileCancellationRefund({
            orderId: part?.orderId ?? row.id,
            subOrderId: part?.id,
            paymentId: part ? part.order?.razorpayPaymentId : (row as Order).razorpayPaymentId,
            refundId: row.cancelRazorpayRefundId,
            amount: Number(row.cancelRefundAmountPaise),
          });
        } catch (error) {
          logger.warn('Cancellation refund lookup deferred', {
            id: row.id, reason: error instanceof Error ? error.message : 'Provider unavailable',
          });
        }
      }
      if (rows.length < 50) break;
      cursor = rows[rows.length - 1]!.id;
    }
  }
}
