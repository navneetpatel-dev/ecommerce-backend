import { Op } from 'sequelize';
import { Product, ReturnRequest, Review, Shipment, SubOrder, SupportTicket, Vendor } from '@database/models';
import {
  PRODUCT_STATUS, RETURN_STATUS, REVIEW_STATUS, SUPPORT_TICKET_STATUS, VENDOR_STATUS,
} from '@core/constants/statuses';
import { countPendingRtoShipments } from '../shipping/adminShipmentQueues';

export async function queryAnalyticsQueueCounts(vendorId?: string) {
  const vendor = vendorId ? { vendorId } : {};
  const vendorOrders = vendorId
    ? [{ model: SubOrder, as: 'subOrder', attributes: [], required: true, where: vendor }]
    : undefined;
  const [pendingProducts, pendingVendors, pendingReviews, pendingReturns, openTickets, pendingRto] =
    await Promise.all([
      Product.count({ where: { ...vendor, status: PRODUCT_STATUS.PENDING_APPROVAL } }),
      Vendor.count({ where: { ...(vendorId ? { id: vendorId } : {}), status: VENDOR_STATUS.PENDING } }),
      Review.count({
        where: { status: REVIEW_STATUS.PENDING },
        include: vendorId
          ? [{ model: Product, as: 'product', attributes: [], required: true, where: vendor }]
          : undefined,
      }),
      ReturnRequest.count({
        include: vendorOrders,
        where: { status: { [Op.in]: [
          RETURN_STATUS.REQUESTED, RETURN_STATUS.APPROVED, RETURN_STATUS.PICKUP_SCHEDULED, RETURN_STATUS.RECEIVED,
        ] } },
      }),
      SupportTicket.count({
        where: { ...(vendorId ? { relatedVendorId: vendorId } : {}), status: { [Op.in]: [
          SUPPORT_TICKET_STATUS.OPEN, SUPPORT_TICKET_STATUS.IN_PROGRESS, SUPPORT_TICKET_STATUS.REOPENED,
        ] } },
      }),
      vendorId
        ? Shipment.count({ where: { status: 'RTO_INITIATED' }, include: vendorOrders })
        : countPendingRtoShipments(),
    ]);
  return { pendingProducts, pendingVendors, pendingReviews, pendingReturns, openTickets, pendingRto };
}
