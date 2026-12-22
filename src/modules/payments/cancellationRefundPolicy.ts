import { REFUND_STATUS } from '@core/constants/statuses';

/** Includes the initial failure. Staff with refund permission may still retry manually. */
export const CANCELLATION_REFUND_MAX_ATTEMPTS = 5;

export function cancellationRefundRetriesExhausted(status: unknown, attempts: unknown): boolean {
  return status === REFUND_STATUS.FAILED && Number(attempts) >= CANCELLATION_REFUND_MAX_ATTEMPTS;
}

export const REFUND_RETRY_CONFLICT = 'Another attempt changed this refund. Check its latest status before retrying.';
