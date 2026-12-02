import { REFUND_STATUS, RETURN_STATUS, RETURN_TYPE } from '@core/constants/statuses';
import type { ReturnRequest } from '@database/models/returnRequest.model';

/** A settled, received refund has already removed its units from the order line. */
export function blocksAnotherReturn(
  row: Pick<ReturnRequest, 'type' | 'status' | 'refundStatus' | 'receivedAt'>,
): boolean {
  return !(row.type === RETURN_TYPE.REFUND &&
    (row.status === RETURN_STATUS.REFUNDED || row.status === RETURN_STATUS.CLOSED) &&
    row.refundStatus === REFUND_STATUS.COMPLETED && row.receivedAt);
}
