import { VENDOR_STATUS } from '@core/constants/statuses';
import { Vendor } from '@database/models/vendor.model';

/**
 * For the platform's view of an order: which parts belong to a suspended seller. They cannot
 * sign in, so shipping or cancelling those parts falls to the platform.
 */
export async function markSuspendedSellers<T extends { subOrders: Array<object> }>(order: T) {
  const vendorOf = (part: object) => String((part as { vendorId?: unknown }).vendorId ?? '');
  const ids = [...new Set(order.subOrders.map(vendorOf).filter(Boolean))];
  const suspended = ids.length
    ? await Vendor.findAll({ where: { id: ids, status: VENDOR_STATUS.SUSPENDED }, attributes: ['id'] })
    : [];
  const barred = new Set(suspended.map((vendor) => String(vendor.id)));
  return { ...order, subOrders: order.subOrders.map((part) => ({ ...part, sellerSuspended: barred.has(vendorOf(part)) })) };
}
