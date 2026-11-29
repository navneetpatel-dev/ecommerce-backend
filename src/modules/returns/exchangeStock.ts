import type { Transaction } from 'sequelize';
import { RETURN_STATUS, RETURN_TYPE, type ReturnStatus } from '@core/constants/statuses';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { ValidationError } from '@core/errors/ValidationError';
import type { OrderItem } from '@database/models/orderItem.model';
import { ProductVariant } from '@database/models/productVariant.model';
import type { ReturnRequest } from '@database/models/returnRequest.model';
import { restoreStock } from '@modules/inventory/restoreStock';
import { changeStock } from '@modules/inventory/stockLedger';

type Row = ReturnRequest & { orderItem?: OrderItem };

/** An approved exchange that has not been picked up can still be called off. */
export const canCallOffExchange = (row: Pick<ReturnRequest, 'type'>, from: ReturnStatus, to: ReturnStatus): boolean =>
  row.type === RETURN_TYPE.EXCHANGE &&
  to === RETURN_STATUS.REJECTED &&
  (from === RETURN_STATUS.APPROVED || from === RETURN_STATUS.PICKUP_SCHEDULED);

function replacementOf(row: Row): { variantId: string; quantity: number } {
  const variantId = row.orderItem?.variantId;
  if (!variantId) throw new ValidationError({ orderItemId: ['Return has no replacement variant'] });
  return { variantId, quantity: Number(row.returnQuantity ?? 1) };
}

/** Takes the replacement out of stock (locked), or refuses when there is not enough. */
async function takeReplacement(row: Row, reason: 'EXCHANGE_RESERVED' | 'EXCHANGE_SENT', actorId: string, t: Transaction) {
  const { variantId, quantity } = replacementOf(row);
  const variant = await ProductVariant.findByPk(variantId, { transaction: t, lock: t.LOCK.UPDATE });
  if (!variant || Number(variant.stock) < quantity) {
    throw new ValidationError(ERROR_MESSAGES.EXCHANGE_OUT_OF_STOCK);
  }
  await changeStock(variantId, -quantity, { reason, actorId, referenceType: 'ReturnRequest', referenceId: row.id }, t);
}

/**
 * What a return's move to `status` does to an exchange's replacement, and the columns recording
 * it: held at approval, handed over at pickup (taken then if it was never held), and back on sale
 * if the exchange is called off. Does nothing for a refund.
 */
export async function moveExchangeStock(row: Row, status: ReturnStatus, actorId: string, t: Transaction) {
  if (row.type !== RETURN_TYPE.EXCHANGE || row.replacementDeliveredAt) return {};
  if (status === RETURN_STATUS.APPROVED && !row.replacementReservedAt) {
    await takeReplacement(row, 'EXCHANGE_RESERVED', actorId, t);
    return { replacementReservedAt: new Date() };
  }
  if (status === RETURN_STATUS.RECEIVED) {
    if (!row.replacementReservedAt) await takeReplacement(row, 'EXCHANGE_SENT', actorId, t);
    return { replacementDeliveredAt: new Date() };
  }
  if (status === RETURN_STATUS.REJECTED && row.replacementReservedAt) {
    const { variantId, quantity } = replacementOf(row);
    const released = { reason: 'EXCHANGE_RELEASED', actorId, referenceType: 'ReturnRequest', referenceId: row.id } as const;
    await restoreStock(variantId, quantity, released, t);
    return { replacementReservedAt: null };
  }
  return {};
}
