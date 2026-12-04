import { Op } from 'sequelize';
import { Product, ReturnRequest, Review, SupportTicket, Vendor } from '@database/models';
import {
  PRODUCT_STATUS, RETURN_STATUS, REVIEW_STATUS, SUPPORT_TICKET_STATUS, VENDOR_STATUS,
} from '@core/constants/statuses';
import { countPendingRtoShipments } from '../shipping/adminShipmentQueues';

export async function queryAnalyticsQueueCounts() {
  const [pendingProducts, pendingVendors, pendingReviews, pendingReturns, openTickets, pendingRto] =
    await Promise.all([
      Product.count({ where: { status: PRODUCT_STATUS.PENDING_APPROVAL } }),
      Vendor.count({ where: { status: VENDOR_STATUS.PENDING } }),
      Review.count({ where: { status: REVIEW_STATUS.PENDING } }),
      ReturnRequest.count({
        where: { status: { [Op.in]: [
          RETURN_STATUS.REQUESTED, RETURN_STATUS.APPROVED, RETURN_STATUS.PICKUP_SCHEDULED, RETURN_STATUS.RECEIVED,
        ] } },
      }),
      SupportTicket.count({
        where: { status: { [Op.in]: [
          SUPPORT_TICKET_STATUS.OPEN, SUPPORT_TICKET_STATUS.IN_PROGRESS, SUPPORT_TICKET_STATUS.REOPENED,
        ] } },
      }),
      countPendingRtoShipments(),
    ]);
  return { pendingProducts, pendingVendors, pendingReviews, pendingReturns, openTickets, pendingRto };
}
