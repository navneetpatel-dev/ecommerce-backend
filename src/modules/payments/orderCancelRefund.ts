import { CANCELLATION_REFUND_MAX_ATTEMPTS, REFUND_RETRY_CONFLICT } from './cancellationRefundPolicy';
import { verifiedRefundStatus } from './razorpayRefund';
import { literal, Op } from 'sequelize';
import { ORDER_STATUS, REFUND_STATUS, RETURN_TYPE } from '@core/constants/statuses';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { logger } from '@core/logger';
import { Order } from '@database/models/order.model';
import { SubOrder } from '@database/models/subOrder.model';
import { ReturnRequest } from '@database/models/returnRequest.model';

/** How many times the refund-retry job tries an order's cancel refund before leaving it to an admin. */
export const ORDER_REFUND_MAX_ATTEMPTS = CANCELLATION_REFUND_MAX_ATTEMPTS;

/** Allow an in-flight refund attempt time to record its result. */
const STALLED_REFUND_MS = 30 * 60 * 1000;

/** Fields that record one more failed try of an order's cancel refund. */
export function failedOrderRefundAttempt() {
  return {
    cancelRefundStatus: REFUND_STATUS.FAILED,
    cancelRefundAttemptCount: literal('"cancelRefundAttemptCount" + 1') as unknown as number,
    cancelRefundLastAttemptAt: new Date(),
  };
}

/** A provider event can beat the API response. Do not acknowledge it until the ID is recorded. */
async function checkCancellationRefundPending(orderId: string, subOrderId?: string) {
  const attributes = ['cancelRefundStatus', 'cancelRazorpayRefundId', 'cancelRefundAmountPaise'];
  const row = subOrderId
    ? await SubOrder.findOne({ where: { id: subOrderId, orderId }, attributes })
    : await Order.findByPk(orderId, { attributes });
  if (row?.cancelRefundStatus === REFUND_STATUS.PENDING) {
    throw new Error('Cancellation refund ID has not been recorded yet');
  }
  return row;
}

/** A delayed success can contradict a failure. Verify the stored transfer before overriding it. */
export async function verifyDelayedCancellationSuccess(
  orderId: string, refundId: string, amount: number, subOrderId?: string,
): Promise<boolean> {
  const row = await checkCancellationRefundPending(orderId, subOrderId);
  if (row?.cancelRefundStatus !== REFUND_STATUS.FAILED || row.cancelRazorpayRefundId !== refundId ||
      amount <= 0 || Number(row.cancelRefundAmountPaise) !== amount) return false;
  const order = await Order.findByPk(orderId, { attributes: ['razorpayPaymentId'] });
  if (!order?.razorpayPaymentId) return false;
  return await verifiedRefundStatus(refundId, order.razorpayPaymentId, amount) === 'processed';
}

/** A bank failure can arrive after acceptance. Only the current, unsettled attempt may fail. */
export async function markCancellationRefundFailed(
  refundId: string,
  orderId: string,
  subOrderId?: string,
): Promise<void> {
  const current = { cancelRazorpayRefundId: refundId, cancelRefundStatus: REFUND_STATUS.INITIATED };
  if (!subOrderId) {
    const [changed] = await Order.update(failedOrderRefundAttempt(), {
      where: { id: orderId, ...current, cancelRefundAmountPaise: { [Op.gt]: 0 } },
    });
    if (!changed) await checkCancellationRefundPending(orderId);
    return;
  }
  const [changed] = await SubOrder.update(failedOrderRefundAttempt(), {
    where: { id: subOrderId, orderId, ...current },
  });
  if (!changed) {
    await checkCancellationRefundPending(orderId, subOrderId);
    return;
  }
  // Fully reversed orders follow their parts without becoming eligible for a second whole refund.
  await Order.update(
    { cancelRefundStatus: REFUND_STATUS.FAILED },
    {
      where: {
        id: orderId,
        status: { [Op.in]: [ORDER_STATUS.CANCELLED, ORDER_STATUS.RETURNED] },
        cancelRefundAmountPaise: null,
        cancelRefundStatus: REFUND_STATUS.INITIATED,
      },
    },
  );
}

/**
 * Retries a whole-order cancellation refund that failed (an admin, or the refund-retry
 * job). Only an order's own refund: one that follows its parts' refunds (a cancel done
 * part by part) is retried per part. Safe to repeat: refunds are matched by purpose.
 */
export function retryOrderCancelRefund(orderId: string): Promise<Order>;
export function retryOrderCancelRefund(orderId: string, expectedAttempts: number): Promise<Order | null>;
export async function retryOrderCancelRefund(orderId: string, expectedAttempts?: number): Promise<Order | null> {
  const order = await Order.findByPk(orderId);
  if (!order) throw new NotFoundError('Order');
  // A job may be holding a stale selection after a manual retry. No attempt was made.
  if (expectedAttempts !== undefined && (
    order.cancelRefundStatus !== REFUND_STATUS.FAILED ||
    order.cancelRefundAttemptCount !== expectedAttempts ||
    expectedAttempts >= ORDER_REFUND_MAX_ATTEMPTS
  )) return null;
  const amountPaise = Number(order.cancelRefundAmountPaise ?? 0);
  if (order.cancelRefundStatus !== REFUND_STATUS.FAILED || amountPaise <= 0) {
    throw new ValidationError({ cancelRefundStatus: ['Only a failed order refund can be retried'] });
  }
  if (!order.razorpayPaymentId) throw new ValidationError(ERROR_MESSAGES.RETURN_NO_RAZORPAY_PAYMENT);
  const failedPart = await SubOrder.count({
    where: { orderId, cancelRefundStatus: REFUND_STATUS.FAILED },
  });
  if (failedPart > 0) {
    throw new ValidationError({ cancelRefundStatus: ["Retry this order's refund from its cancelled parts"] });
  }

  // Claim the retry so the job and an admin cannot both refund the card.
  const [claimed] = await Order.update(
    { cancelRefundStatus: REFUND_STATUS.PENDING },
    {
      where: {
        id: orderId,
        cancelRefundStatus: REFUND_STATUS.FAILED,
        cancelRefundAttemptCount: expectedAttempts ?? order.cancelRefundAttemptCount,
      },
    },
  );
  if (claimed === 0) {
    if (expectedAttempts !== undefined) return null;
    throw new ValidationError(REFUND_RETRY_CONFLICT);
  }

  const claim = {
    id: orderId, cancelRefundStatus: REFUND_STATUS.PENDING, cancelRefundAttemptCount: order.cancelRefundAttemptCount,
  };
  try {
    const { paymentsService } = await import('./payments.service');
    const refundId = await paymentsService.createRazorpayRefund(order.razorpayPaymentId, amountPaise, {
      orderId,
      reason: 'ORDER_CANCEL',
    });
    await Order.update(
      { cancelRefundStatus: REFUND_STATUS.INITIATED, cancelRazorpayRefundId: refundId },
      { where: claim },
    );
  } catch (error) {
    logger.warn('Order cancel refund retry failed', {
      orderId,
      reason: error instanceof Error ? error.message : String(error),
    });
    await Order.update(failedOrderRefundAttempt(), { where: claim });
    throw new ValidationError(ERROR_MESSAGES.PART_REFUND_FAILED);
  }
  return order.reload();
}

/** The refund-retry job's pass over failed order refunds, oldest attempt first. */
export async function retryFailedOrderCancelRefunds(limit = 50): Promise<{ retried: number; failed: number }> {
  const orders = await Order.findAll({
    where: {
      cancelRefundStatus: REFUND_STATUS.FAILED,
      cancelRefundAmountPaise: { [Op.gt]: 0 },
      cancelRefundAttemptCount: { [Op.lt]: ORDER_REFUND_MAX_ATTEMPTS },
    },
    attributes: ['id', 'cancelRefundAttemptCount'],
    order: [['cancelRefundLastAttemptAt', 'ASC NULLS FIRST']],
    limit,
  });
  let retried = 0;
  let failed = 0;
  for (const order of orders) {
    try {
      if (await retryOrderCancelRefund(order.id, order.cancelRefundAttemptCount)) retried += 1;
    } catch {
      failed += 1;
    }
  }
  return { retried, failed };
}

/**
 * Requeue interrupted attempts. The retry looks up matching provider refunds before
 * creating one, including when the worker stopped after sending the request.
 */
export async function failStalledRefunds(now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - STALLED_REFUND_MS);
  const [returns] = await ReturnRequest.update(
    { refundStatus: REFUND_STATUS.FAILED, lastRefundAttemptAt: now },
    {
      where: {
        type: RETURN_TYPE.REFUND,
        // PENDING claims retain the previous failed attempt's ID until the retry
        // records its own ID and becomes INITIATED. Leave tracked transfers alone.
        [Op.or]: [
          { refundStatus: REFUND_STATUS.PENDING },
          { refundStatus: REFUND_STATUS.INITIATED, razorpayRefundId: null },
        ],
        razorpayRefundAmount: { [Op.gt]: 0 },
        updatedAt: { [Op.lt]: before },
      },
    },
  );
  const [parts] = await SubOrder.update(
    { cancelRefundStatus: REFUND_STATUS.FAILED, cancelRefundLastAttemptAt: now },
    {
      where: {
        cancelRefundStatus: REFUND_STATUS.PENDING,
        cancelRefundAmountPaise: { [Op.gt]: 0 },
        updatedAt: { [Op.lt]: before },
      },
    },
  );
  const [orders] = await Order.update(
    { cancelRefundStatus: REFUND_STATUS.FAILED, cancelRefundLastAttemptAt: now },
    {
      where: {
        cancelRefundStatus: REFUND_STATUS.PENDING,
        cancelRefundAmountPaise: { [Op.gt]: 0 },
        updatedAt: { [Op.lt]: before },
      },
    },
  );
  const stalled = returns + parts + orders;
  if (stalled > 0) logger.warn('Stalled card refunds marked for retry', { returns, parts, orders });
  return stalled;
}
