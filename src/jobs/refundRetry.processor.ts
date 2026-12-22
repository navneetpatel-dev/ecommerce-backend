import { reconcileReturnRefunds } from '@modules/returns/returnRefundReconciliation';
import { reconcileCancellationRefunds } from '@modules/payments/cancellationRefundReconciliation';
import { Op } from 'sequelize';
import { logger } from '@core/logger';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { REFUND_STATUS, RETURN_TYPE } from '@core/constants/statuses';
import { returnsService } from '@modules/returns/returns.service';
import { RETURN_REFUND_MAX_ATTEMPTS } from '@modules/returns/refundRetryPolicy';
import { retryFailedPartCardRefunds } from '@modules/payments/partCardRefund';
import { failStalledRefunds, retryFailedOrderCancelRefunds } from '@modules/payments/orderCancelRefund';

export const REFUND_RETRY_JOB = 'refund-retry';

export async function runRefundRetry(): Promise<{ retried: number; failed: number }> {
  // Refunds cut off before they reached Razorpay are retried below like failed ones.
  await failStalledRefunds();
  await reconcileCancellationRefunds();
  await reconcileReturnRefunds();
  const rows = await ReturnRequest.findAll({
    where: {
      type: RETURN_TYPE.REFUND,
      refundStatus: REFUND_STATUS.FAILED,
      razorpayRefundAmount: { [Op.gt]: 0 },
      refundAttemptCount: { [Op.lt]: RETURN_REFUND_MAX_ATTEMPTS },
    },
    limit: 50,
    order: [['lastRefundAttemptAt', 'ASC']],
  });

  let retried = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      if (await returnsService.retryRazorpayRefund(row.id, 'system', row.refundAttemptCount)) {
        retried += 1;
      }
    } catch (err) {
      failed += 1;
      logger.warn('Refund retry failed', {
        returnId: row.id,
        error: err instanceof Error ? err.message : err,
      });
    }
  }

  // Card refunds of cancelled and RTO'd parts, too.
  const parts = await retryFailedPartCardRefunds();
  retried += parts.retried;
  failed += parts.failed;
  // And whole-order cancellation refunds.
  const orders = await retryFailedOrderCancelRefunds();
  retried += orders.retried;
  failed += orders.failed;

  logger.info('Refund retry job finished', { retried, failed });
  return { retried, failed };
}
