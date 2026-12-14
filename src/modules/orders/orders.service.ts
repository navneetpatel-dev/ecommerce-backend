import { NotFoundError } from '@core/errors/NotFoundError';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { ValidationError } from '@core/errors/ValidationError';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { ordersRepository } from './orders.repository';
import { assertPartPaidFor } from '@modules/suborders/subOrderTransitions';
import { returnableOrderItemIds } from './orderReturnability';
import { canReviewLine, orderItemReviewStates } from './orderItemReviews';
import { ORDER_VENDOR_ATTRIBUTES } from './orderPublicAttributes';
import { markSuspendedSellers } from './suspendedParts';
import { sequelize } from '@database/models';
import { OrderItem } from '@database/models/orderItem.model';
import { Vendor } from '@database/models/vendor.model';
import { Shipment } from '@database/models/shipment.model';
import { ShipmentAttempt } from '@database/models/shipmentAttempt.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { Product } from '@database/models/product.model';
import { mapOrderResponse, mapOrderSummaryResponse } from './orderDisplayMappers';
import { withoutSellerFigures } from './sellerFigures';
import { appliedCouponsForOrder } from '@modules/coupons/couponUsage';
import { cancelPaidOrder } from './ordersCancel.service';
import type { GetOrdersQuery } from './orders.dto';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { blocksAnotherReturn } from '@modules/returns/returnLineEligibility';
import { Op } from 'sequelize';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { ORDER_STATUS, REFUND_STATUS, RETURN_STATUS } from '@core/constants/statuses';
import { logAudit } from '@modules/audit/audit.service';
import type { Order } from '@database/models/order.model';

/**
 * Transitions reachable through this manual, admin-facing endpoint.
 * DELIVERED is deliberately absent — it's only reachable through the
 * cascade in `shippingService`'s `cascadeOrderDeliveredAndNotify`, once
 * every suborder's shipment has reached DELIVERED. A customer's paid
 * order has its own dedicated flow (`POST /:id/cancel` -> `cancelPaidOrder`)
 * that atomically handles stock restores, refunds, wallet rollbacks,
 * and ledger cleanups; this manual status-transition path is for
 * exceptional support interventions only. SHIPPED is absent too: an order ships
 * part by part and follows its parts (`rollUpOrderStatus`).
 */
const ORDER_MANUAL_TRANSITIONS: Record<string, string[]> = {
  PENDING: [ORDER_STATUS.CONFIRMED, ORDER_STATUS.CANCELLED],
  CONFIRMED: [ORDER_STATUS.CANCELLED],
};

function assertOrderTransition(from: string, to: string) {
  if (!ORDER_MANUAL_TRANSITIONS[from]?.includes(to)) {
    throw new ValidationError({ status: [`Cannot move an order from ${from} to ${to} here`] });
  }
}

const orderDetailInclude = [
  {
    association: 'subOrders',
    include: [
      { model: Vendor, as: 'vendor', attributes: ORDER_VENDOR_ATTRIBUTES },
      {
        model: OrderItem,
        as: 'items',
        // Legacy lines use catalog media and options when their snapshot is absent.
        include: [
          {
            model: ProductVariant,
            as: 'variant',
            required: false,
            paranoid: false,
            include: [
              {
                model: Product,
                as: 'product',
                required: false,
                paranoid: false,
                include: ['images'],
              },
            ],
          },
        ],
      },
      {
        model: Shipment,
        as: 'shipment',
        include: [
          {
            model: ShipmentAttempt,
            as: 'attempts',
            separate: true,
            order: [['attemptNumber', 'ASC']] as [string, string][],
          },
        ],
      },
    ],
  },
  { association: 'shippingAddress' },
];

export class OrdersService {
  async getOrders(userId: string | null, query: GetOrdersQuery) {
    const offset = paginationOffset(query.page, query.limit);
    const { rows, count } = await ordersRepository.findSummaryWithFilters({
      userId: userId ?? undefined,
      status: query.status,
      paymentStatus: query.paymentStatus,
      paymentMethod: query.paymentMethod,
      createdFrom: query.createdFrom,
      createdTo: query.createdTo,
      search: query.search,
      limit: query.limit,
      offset,
    });

    return {
      orders: rows.map((row) =>
        mapOrderSummaryResponse(row as unknown as Record<string, unknown>),
      ),
      pagination: buildPaginationMeta(count, query.page, query.limit),
    };
  }

  /**
   * Order history is intentionally UNSCOPED.
   * OrderItem.productName / unitPrice are frozen snapshots from checkout — later
   * vendor suspension or product unpublish must not hide or rewrite past purchases.
   */
  async getOrderById(id: string, userId?: string) {
    const order = await ordersRepository.findById(id, {
      include: orderDetailInclude,
    });
    if (!order) throw new NotFoundError('Order');
    if (userId && order.userId !== userId) {
      throw new ForbiddenError(ERROR_MESSAGES.NO_ACCESS_TO_ORDER);
    }
    const mapped = {
      ...mapOrderResponse(order as unknown as Record<string, unknown>),
      // Most orders use no coupon, and have nothing to look up.
      appliedCoupons: order.couponId || order.appliedCouponIds?.length ? await appliedCouponsForOrder(id) : [],
    };
    const { returnIdsByLine, ...summary } = await this.orderReturnSummary(
      mapped.subOrders as unknown as Array<{ id: string }>,
    );
    const { returnable, windowClosed } = await returnableOrderItemIds(
      ((order as unknown as { subOrders?: unknown[] }).subOrders ?? []) as Parameters<typeof returnableOrderItemIds>[0],
      new Set(returnIdsByLine.keys()),
    );
    const reviewStates = await orderItemReviewStates(
      mapped.subOrders.flatMap((part) => part.items.map((item) => String(item.id))),
    );
    const detail = {
      ...mapped,
      subOrders: mapped.subOrders.map((part) => ({
        ...part,
        items: part.items.map((item) => {
          const reviewState = reviewStates.get(String(item.id));
          return {
            ...item,
            canReturn: returnable.has(String(item.id)),
            returnRequestId: returnIdsByLine.get(String(item.id)) ?? null,
            returnWindowClosed: windowClosed.has(String(item.id)),
            productId: reviewState?.productId ?? null,
            // Only the buyer reading their own order may review it.
            canReview: Boolean(userId) && canReviewLine((part as { status?: unknown }).status, reviewState),
            review: reviewState?.review ?? null,
          };
        }),
      })),
      ...summary,
    };
    // A shopper reading their own order never sees the seller's figures.
    return userId ? withoutSellerFigures(detail) : markSuspendedSellers(detail);
  }

  async cancelPaidOrder(orderId: string, userId: string, isAdmin: boolean) {
    return cancelPaidOrder(orderId, userId, isAdmin);
  }

  private async orderReturnSummary(subOrders: Array<{ id: string }>) {
    const subOrderIds = subOrders.map((sub) => sub.id).filter(Boolean);
    if (subOrderIds.length === 0) {
      return {
        openReturnCount: 0,
        returnRefundAlerts: [] as Array<{ id: string; refundStatus: string }>,
        returnIdsByLine: new Map<string, string>(),
      };
    }
    const rows = await ReturnRequest.findAll({
      where: { subOrderId: { [Op.in]: subOrderIds } },
      attributes: ['id', 'status', 'type', 'refundStatus', 'orderItemId', 'receivedAt'],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
    });
    const openStatuses = new Set<string>([
      RETURN_STATUS.REQUESTED,
      RETURN_STATUS.APPROVED,
      RETURN_STATUS.PICKUP_SCHEDULED,
      RETURN_STATUS.RECEIVED,
    ]);
    const openReturnCount = rows.filter((row) => openStatuses.has(row.status)).length;
    const returnRefundAlerts = rows
      .filter((row) => row.refundStatus === REFUND_STATUS.INITIATED || row.refundStatus === REFUND_STATUS.FAILED)
      .map((row) => ({ id: row.id, refundStatus: String(row.refundStatus) }));
    const returnIdsByLine = new Map<string, string>();
    for (const row of rows) {
      if (row.orderItemId && blocksAnotherReturn(row) && !returnIdsByLine.has(row.orderItemId)) {
        returnIdsByLine.set(row.orderItemId, row.id);
      }
    }
    return { openReturnCount, returnRefundAlerts, returnIdsByLine };
  }

  async updateOrderStatus(id: string, status: string, actorId?: string) {
    if (status === ORDER_STATUS.CANCELLED) {
      await cancelPaidOrder(id, actorId ?? 'SYSTEM', true);
      if (actorId) {
        await logAudit({
          actorId,
          action: 'ORDER_STATUS_UPDATED',
          entityType: 'Order',
          entityId: id,
          metadata: { newStatus: status, adminCancelled: true },
        });
      }
      return this.getOrderById(id);
    }

    await sequelize.transaction(async (t) => {
      const order = await ordersRepository.findById(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!order) throw new NotFoundError('Order');

      assertOrderTransition(order.status, status);
      // An online order is confirmed by its payment, never by hand before it lands.
      assertPartPaidFor(order);
      await ordersRepository.update(
        id,
        { status: status as Order['status'], updatedBy: actorId ?? null },
        { transaction: t },
      );

      if (actorId) {
        await logAudit({
          actorId,
          action: 'ORDER_STATUS_UPDATED',
          entityType: 'Order',
          entityId: id,
          metadata: { previousStatus: order.status, newStatus: status },
          transaction: t,
        });
      }
    });
    // Read after commit: inside, it ran on another connection and saw the old status.
    return this.getOrderById(id);
  }
}

export const ordersService = new OrdersService();
