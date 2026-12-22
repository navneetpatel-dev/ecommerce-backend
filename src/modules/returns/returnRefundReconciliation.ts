import { Op } from 'sequelize';
import { razorpayConfigured } from '@config/razorpay';
import { REFUND_STATUS, RETURN_TYPE } from '@core/constants/statuses';
import { logger } from '@core/logger';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { SubOrder } from '@database/models/subOrder.model';
import { Order } from '@database/models/order.model';
import { verifiedRefundStatus } from '@modules/payments/razorpayRefund';
import { toPaise } from '@modules/pricing/money';
import { markReturnCardRefundFailed } from './returnCardRefund';
import { returnsService } from './returns.service';

/** Poll accepted card refunds after a webhook grace period. Never reissue on a failed lookup. */
export async function reconcileReturnRefunds(now = new Date()): Promise<void> {
  if (!razorpayConfigured) return;
  const before = new Date(now.getTime() - 30 * 60_000);
  let cursor: string | undefined;
  for (;;) {
    const rows: ReturnRequest[] = await ReturnRequest.findAll({
      where: {
        type: RETURN_TYPE.REFUND,
        refundStatus: REFUND_STATUS.INITIATED,
        razorpayRefundId: { [Op.ne]: null },
        razorpayRefundAmount: { [Op.gt]: 0 },
        updatedAt: { [Op.lt]: before },
        ...(cursor ? { id: { [Op.gt]: cursor } } : {}),
      },
      attributes: ['id', 'razorpayRefundId', 'razorpayRefundAmount'],
      include: [{
        model: SubOrder, as: 'subOrder', attributes: ['id'],
        include: [{ model: Order, as: 'order', attributes: ['razorpayPaymentId'] }],
      }],
      order: [['id', 'ASC']],
      limit: 50,
    });
    for (const row of rows) {
      const paymentId = (row as ReturnRequest & { subOrder?: { order?: Order } }).subOrder?.order?.razorpayPaymentId;
      const razorpayRefundId = row.razorpayRefundId;
      if (!paymentId || !razorpayRefundId) continue;
      try {
        const amountPaise = toPaise(Number(row.razorpayRefundAmount));
        const status = await verifiedRefundStatus(razorpayRefundId, paymentId, amountPaise);
        if (status === 'processed') {
          await returnsService.markRazorpayRefundProcessed({
            returnRequestId: row.id, razorpayRefundId, paymentId, amountPaise,
          });
        } else if (status === 'failed') {
          await markReturnCardRefundFailed(razorpayRefundId, row.id);
        }
      } catch (error) {
        logger.warn('Return refund lookup deferred', {
          returnId: row.id, reason: error instanceof Error ? error.message : 'Provider unavailable',
        });
      }
    }
    if (rows.length < 50) return;
    cursor = rows[rows.length - 1]!.id;
  }
}
