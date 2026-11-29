import { MAX_CART_LINE_QUANTITY } from '@modules/cart/cart.constants';

/**
 * The most stock a shopper is told of: what one order line can take. More than this only says
 * "plenty", so how much a seller holds cannot be read off the shop.
 */
export const SHOPPER_STOCK_CAP = MAX_CART_LINE_QUANTITY;

export const shopperStock = (stock: unknown): number => Math.min(Number(stock ?? 0), SHOPPER_STOCK_CAP);

/** Why a variant's stock changed (`stock_movements.reason`). */
export const STOCK_MOVEMENT_REASON = {
  NEW_OPTION: 'NEW_OPTION',
  MANUAL_EDIT: 'MANUAL_EDIT',
  ORDER_PLACED: 'ORDER_PLACED',
  ORDER_CANCELLED: 'ORDER_CANCELLED',
  PAYMENT_NOT_COMPLETED: 'PAYMENT_NOT_COMPLETED',
  RETURNED_TO_ORIGIN: 'RETURNED_TO_ORIGIN',
  RETURN_RESTOCKED: 'RETURN_RESTOCKED',
  EXCHANGE_SENT: 'EXCHANGE_SENT',
  EXCHANGE_RESERVED: 'EXCHANGE_RESERVED',
  EXCHANGE_RELEASED: 'EXCHANGE_RELEASED',
} as const;
export type StockMovementReason = (typeof STOCK_MOVEMENT_REASON)[keyof typeof STOCK_MOVEMENT_REASON];
