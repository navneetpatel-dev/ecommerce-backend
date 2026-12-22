import { cancellationRefundRetriesExhausted } from '@modules/payments/cancellationRefundPolicy';
import { col, literal, Op, where, type Includeable, type WhereOptions } from 'sequelize';
import { PAYMENT_STATUS, REFUND_STATUS, RETURN_TYPE } from '@core/constants/statuses';
import type { GetSubOrdersQuery } from './suborders.dto';
import { Order } from '@database/models/order.model';
import { SubOrder } from '@database/models/subOrder.model';
import { Shipment } from '@database/models/shipment.model';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { OrderItem } from '@database/models/orderItem.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { Product } from '@database/models/product.model';
import { Address } from '@database/models/address.model';
import { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { fromPaise, roundMoney, toPaise } from '@modules/pricing/money';
import { isWalletFundedOrder, walletShareOfRefundPaise } from '@modules/pricing/refundSplit';
import { mapSubOrder } from '@modules/orders/orderDisplayMappers';
import { ORDER_VENDOR_ATTRIBUTES } from '@modules/orders/orderPublicAttributes';
import { VENDOR_VISIBLE_ORDER_WHERE } from './subOrderTransitions';

export const shipmentInclude = {
  model: Shipment,
  as: 'shipment' as const,
};

export const returnRequestInclude = {
  model: ReturnRequest,
  as: 'returnRequests' as const,
};

export function suborderCancelCashShare(order: Order, customerRefund: number): number {
  if (isWalletFundedOrder(order)) return 0;
  const refundPaise = toPaise(customerRefund);
  return fromPaise(refundPaise - walletShareOfRefundPaise(order, refundPaise));
}

export function mapSubOrderRow(row: SubOrder) {
  const plain = (typeof row.get === 'function' ? row.get({ plain: true }) : row) as Record<string, unknown> & {
    order?: {
      paymentStatus?: string;
      cancelRefundStatus?: string | null;
      cancelRefundAttemptCount?: number;
      cancelRefundAmountPaise?: number | null;
      totalAmount?: unknown;
      walletAmountUsed?: unknown;
      shippingAddress?: unknown;
      user?: { id?: string; name?: string; email?: string };
    };
    returnRequests?: ReturnRequest[];
  };
  const mapped = mapSubOrder(plain);
  const extra: Record<string, unknown> = {
    returnRequests: plain.returnRequests ?? [],
    shippingAddress: plain.order?.shippingAddress ?? null,
    customer: plain.order?.user ?? null,
  };
  // A whole-order cancellation has one bank refund. Share its state without attributing its total to each seller.
  if (!mapped.cancelRefundStatus && mapped.status === 'CANCELLED' && Number(plain.order?.cancelRefundAmountPaise) > 0) {
    extra.cancelRefundStatus = plain.order?.cancelRefundStatus;
    if (cancellationRefundRetriesExhausted(extra.cancelRefundStatus, plain.order?.cancelRefundAttemptCount)) {
      extra.cancelRefundRetriesExhausted = true;
    }
  }
  // The parent stays paid while another seller is still fulfilling its share.
  // Only frozen refund requests reduced customerTotal. A zero balance alone
  // does not settle a part while even one transfer is still outstanding.
  const refunds = plain.returnRequests?.filter(request =>
    request.type === RETURN_TYPE.REFUND && request.refundMerchandiseAmountPaise != null,
  ) ?? [];
  const returned = plain.order?.paymentStatus === PAYMENT_STATUS.PAID &&
    plain.customerTotal != null && Number(plain.customerTotal) === 0 &&
    refunds.some(request => Number(request.refundAmount) > 0) &&
    refunds.every(request => request.refundStatus === REFUND_STATUS.COMPLETED);
  const paymentStatus = mapped.cancelRefundStatus === REFUND_STATUS.COMPLETED || returned
    ? PAYMENT_STATUS.REFUNDED
    : plain.order?.paymentStatus;
  if (plain.order) {
    extra.order = {
      ...plain.order,
      totalAmount: roundMoney(plain.order.totalAmount),
      walletAmountUsed: roundMoney(plain.order.walletAmountUsed),
    };
  }
  return { ...mapped, ...extra, paymentStatus };
}

/** Filter the seller's payment state before counting and paginating the results. */
function partPaymentFilter(status: GetSubOrdersQuery['paymentStatus']): WhereOptions {
  if (!status) return {};
  const refund = col('SubOrder.cancelRefundStatus');
  // Mirror mapSubOrderRow without filtering the included return history.
  const returned = `("SubOrder"."customerTotal" IS NOT DISTINCT FROM 0 AND EXISTS (
    SELECT 1 FROM return_requests rr
    WHERE rr."subOrderId" = "SubOrder"."id" AND rr."deletedAt" IS NULL
      AND rr.type = '${RETURN_TYPE.REFUND}' AND rr."refundMerchandiseAmountPaise" IS NOT NULL
    HAVING BOOL_OR(rr."refundAmount" > 0)
      AND BOOL_AND(rr."refundStatus" IS NOT DISTINCT FROM '${REFUND_STATUS.COMPLETED}')
  ))`;
  const completed = where(refund, Op.eq, REFUND_STATUS.COMPLETED);
  if (status === PAYMENT_STATUS.REFUNDED) {
    return { [Op.and]: [{ [Op.or]: [
      { paymentStatus: status }, completed, { paymentStatus: PAYMENT_STATUS.PAID, [Op.and]: [literal(returned)] },
    ] }] };
  }
  if (status === PAYMENT_STATUS.PAID) {
    return {
      paymentStatus: status,
      [Op.and]: [
        { [Op.or]: [where(refund, Op.is, null), where(refund, Op.ne, REFUND_STATUS.COMPLETED)] },
        literal(`NOT ${returned}`),
      ],
    };
  }
  return { paymentStatus: status };
}

export function suborderListIncludes(
  vendorId?: string | null,
  filters?: Pick<GetSubOrdersQuery, 'paymentStatus' | 'paymentMethod' | 'createdFrom' | 'createdTo'>,
): Includeable[] {
  const { paymentStatus, paymentMethod, createdFrom, createdTo } = filters ?? {};
  const dateRange = createdFrom || createdTo
    ? {
      ...(createdFrom ? { [Op.gte]: createdFrom } : {}),
      ...(createdTo ? { [Op.lte]: createdTo } : {}),
    }
    : undefined;
  const orderWhere: WhereOptions = {
    ...(vendorId ? VENDOR_VISIBLE_ORDER_WHERE : {}),
    ...partPaymentFilter(paymentStatus),
    ...(paymentMethod ? { paymentMethod } : {}),
    ...(dateRange ? { createdAt: dateRange } : {}),
  };
  const requireOrder = Boolean(vendorId || paymentStatus || paymentMethod || dateRange);
  const orderInclude = {
    model: Order,
    as: 'order' as const,
    ...(requireOrder ? { where: orderWhere, required: true } : {}),
    include: [
      { model: Address, as: 'shippingAddress' },
      { model: User, as: 'user', attributes: ['id', 'name', 'email'] },
    ],
  };

  return [
    {
      model: OrderItem,
      as: 'items',
      include: [
        {
          model: ProductVariant,
          as: 'variant',
          required: false,
          // Order history keeps showing a variant the vendor has since removed.
          paranoid: false,
          include: [{ model: Product, as: 'product', required: false, paranoid: false, include: ['images'] }],
        },
      ],
    },
    orderInclude,
    { model: Vendor, as: 'vendor', attributes: ORDER_VENDOR_ATTRIBUTES },
    shipmentInclude,
    returnRequestInclude,
  ];
}
