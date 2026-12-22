import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { REFUND_STATUS, RETURN_TYPE } from '@core/constants/statuses';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { OrderItem } from '@database/models/orderItem.model';
import { SubOrder } from '@database/models/subOrder.model';
import { Order } from '@database/models/order.model';
import { paymentsService } from '@modules/payments/payments.service';
import { toPaise } from '@modules/pricing/money';
import { notificationsService } from '@modules/notifications/notifications.service';
import { orderReference } from '@modules/orders/orderReference';
import { RETURN_REFUND_MAX_ATTEMPTS } from './refundRetryPolicy';

/** A return's card share, frozen in the refund transaction and sent to Razorpay after it. */
export type PendingReturnCardRefund = { returnId: string; paymentId: string; amountPaise: number };

/** Records a failure only for the tracked Razorpay attempt, preserving any newer retry. */
export async function markReturnCardRefundFailed(refundId: string, returnId?: string): Promise<void> {
  const row = returnId
    ? await ReturnRequest.findByPk(returnId)
    : await ReturnRequest.findOne({ where: { razorpayRefundId: refundId } });
  if (!row || row.type === RETURN_TYPE.EXCHANGE) return;

  if (
    (row.refundStatus === REFUND_STATUS.INITIATED && !row.razorpayRefundId) ||
    row.refundStatus === REFUND_STATUS.PENDING
  ) {
    // Razorpay can deliver the event before the create call returns. Let Razorpay retry
    // after the new refund ID is saved, so we can distinguish it from an older attempt.
    throw new Error('Return refund ID has not been recorded yet');
  }

  if (row.refundStatus !== REFUND_STATUS.INITIATED || row.razorpayRefundId !== refundId) return;

  await ReturnRequest.update(
    {
      refundStatus: REFUND_STATUS.FAILED,
      refundAttemptCount: Number(row.refundAttemptCount ?? 0) + 1,
      lastRefundAttemptAt: new Date(),
      refundFailureReason: 'Razorpay could not process the refund',
    },
    { where: { id: row.id, razorpayRefundId: refundId, refundStatus: REFUND_STATUS.INITIATED } },
  );
}

/**
 * Sends a return's card share to Razorpay, after the transaction that froze it committed.
 * A failure is recorded on the return (FAILED, for the retry job) and rethrown as
 * "refund pending", so the caller's request reports it.
 */
export async function sendReturnCardRefund(
  pending: PendingReturnCardRefund,
  orderItemId: string,
  slaDays: number,
): Promise<void> {
  let refundId: string;
  try {
    refundId = await paymentsService.createRazorpayRefund(pending.paymentId, pending.amountPaise, {
      returnRequestId: pending.returnId,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Refund failed';
    const failedRow = await ReturnRequest.findByPk(pending.returnId);
    if (failedRow) {
      await ReturnRequest.update(
        {
          refundStatus: REFUND_STATUS.FAILED,
          refundAttemptCount: Number(failedRow.refundAttemptCount ?? 0) + 1,
          lastRefundAttemptAt: new Date(),
          refundFailureReason: message.slice(0, 255),
        },
        { where: { id: failedRow.id, refundStatus: REFUND_STATUS.INITIATED, razorpayRefundId: null } },
      );
    }
    throw new ValidationError('The return was saved, but the bank refund failed. Use Retry refund to try again.');
  }

  const [recorded] = await ReturnRequest.update(
    { razorpayRefundId: refundId },
    { where: { id: pending.returnId, refundStatus: REFUND_STATUS.INITIATED, razorpayRefundId: null } },
  );
  if (recorded === 0) return;

  const orderItem = await OrderItem.findByPk(orderItemId, {
    include: [{ model: SubOrder, as: 'subOrder', include: [{ model: Order, as: 'order' }] }],
  });
  const order = (orderItem as (OrderItem & { subOrder?: SubOrder & { order?: Order } }) | null)?.subOrder
    ?.order;
  if (order?.userId) {
    void notificationsService.sendRefundInitiated(order.userId, pending.returnId, {
      orderId: order.id,
      orderNumber: orderReference(order.id),
      amount: Number(pending.amountPaise) / 100,
      slaDays,
    });
  }
}

/**
 * Retries a return's card refund that failed. Claimed first, so the retry job and an admin
 * retrying at once cannot both refund the card.
 */
export async function retryReturnCardRefund(
  returnRequestId: string, actorId: string, expectedFailures?: number,
): Promise<boolean> {
  const row = await ReturnRequest.findByPk(returnRequestId);
  if (!row) throw new NotFoundError('ReturnRequest');
  const automatic = actorId === 'system';
  if (row.type === RETURN_TYPE.EXCHANGE) {
    if (automatic) return false;
    throw new ValidationError(ERROR_MESSAGES.RETURN_NO_RAZORPAY_REFUND);
  }
  const failures = row.refundAttemptCount;
  if (automatic && (failures >= RETURN_REFUND_MAX_ATTEMPTS ||
      (expectedFailures !== undefined && failures !== expectedFailures) ||
      row.refundStatus !== REFUND_STATUS.FAILED)) return false;
  if (row.refundStatus !== REFUND_STATUS.FAILED) {
    throw new ValidationError(ERROR_MESSAGES.RETURN_REFUND_RETRY_FAILED_ONLY);
  }
  const razorpayAmount = Number(row.razorpayRefundAmount ?? 0);
  if (razorpayAmount <= 0) {
    throw new ValidationError(ERROR_MESSAGES.RETURN_NO_RAZORPAY_REFUND);
  }

  const orderItem = await OrderItem.findByPk(row.orderItemId, {
    include: [{ model: SubOrder, as: 'subOrder', include: [{ model: Order, as: 'order' }] }],
  });
  const order = (orderItem as (OrderItem & { subOrder?: SubOrder & { order?: Order } }) | null)?.subOrder?.order;
  const paymentId = order?.razorpayPaymentId;
  if (!paymentId) throw new ValidationError(ERROR_MESSAGES.RETURN_NO_RAZORPAY_PAYMENT);

  // A competing attempt can already be back at FAILED. Claim only the failure we read.
  const [claimed] = await ReturnRequest.update(
    { refundStatus: REFUND_STATUS.PENDING },
    { where: { id: row.id, refundStatus: REFUND_STATUS.FAILED, refundAttemptCount: failures } },
  );
  if (claimed === 0) {
    if (automatic) return false;
    throw new ValidationError('Another attempt changed this refund. Check its latest status before retrying.');
  }

  const amountPaise = toPaise(razorpayAmount);
  let refundId: string;
  const retryWhere = { id: row.id, refundAttemptCount: failures, refundStatus: REFUND_STATUS.PENDING, razorpayRefundId: row.razorpayRefundId ?? null };
  const updatedBy = actorId === 'system' ? row.userId : actorId;
  try {
    refundId = await paymentsService.createRazorpayRefund(paymentId, amountPaise, {
      returnRequestId: row.id,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Refund failed';
    await ReturnRequest.update(
      {
        refundStatus: REFUND_STATUS.FAILED,
        refundAttemptCount: Number(row.refundAttemptCount ?? 0) + 1,
        lastRefundAttemptAt: new Date(),
        refundFailureReason: message.slice(0, 255),
        updatedBy,
      },
      { where: retryWhere },
    );
    throw new ValidationError('The return was saved, but the bank refund failed. Use Retry refund to try again.');
  }

  await ReturnRequest.update(
    { razorpayRefundId: refundId, refundStatus: REFUND_STATUS.INITIATED, refundFailureReason: null, updatedBy },
    { where: retryWhere },
  );
  return true;
}
