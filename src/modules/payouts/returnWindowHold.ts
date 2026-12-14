import { Op, type IncludeOptions } from 'sequelize';
import { sequelize } from '@database/models';
import { OrderItem } from '@database/models/orderItem.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { Product } from '@database/models/product.model';
import { Shipment } from '@database/models/shipment.model';
import { SubOrder } from '@database/models/subOrder.model';
import { ORDER_STATUS, RETURN_STATUS } from '@core/constants/statuses';
import { soldReturnDays } from '@modules/returns/returnWindow';

const DAY_MS = 24 * 60 * 60 * 1000;

const OPEN_PAYOUT_BLOCKING_RETURN_STATUSES = [
  RETURN_STATUS.REQUESTED,
  RETURN_STATUS.APPROVED,
  RETURN_STATUS.PICKUP_SCHEDULED,
  RETURN_STATUS.RECEIVED,
] as const;

export function payoutReturnWindowCutoff(defaultReturnWindowDays: number): Date {
  const days = Number.isFinite(defaultReturnWindowDays) && defaultReturnWindowDays > 0 ? defaultReturnWindowDays : 7;
  return new Date(Date.now() - days * DAY_MS);
}

/** The same eligibility applies when finding payout candidates and when locking them. */
export function payoutEligibleSubOrderInclude(windowCutoff: Date): IncludeOptions {
  const statuses = OPEN_PAYOUT_BLOCKING_RETURN_STATUSES.map((status) => `'${status}'`).join(', ');
  const noOpenReturn = sequelize.literal(
    `NOT EXISTS (SELECT 1 FROM return_requests AS rr WHERE rr."subOrderId" = "SubOrder"."id" AND rr.status IN (${statuses}) AND rr."deletedAt" IS NULL)`,
  );
  return {
    model: SubOrder,
    attributes: ['id', 'orderId', 'status'],
    required: true,
    where: {
      status: ORDER_STATUS.DELIVERED,
      [Op.and]: [noOpenReturn],
    },
    include: [
      {
        model: Shipment,
        as: 'shipment' as const,
        attributes: ['id', 'deliveredAt'],
        required: true,
        where: {
          deliveredAt: { [Op.ne]: null, [Op.lte]: windowCutoff },
        },
      },
    ],
  };
}

export type DeliveredSubOrder = { id: string; deliveredAt: Date };

/**
 * Sub-orders whose items can still be returned: delivered less than the longest return
 * window their items were sold with ago. The payout run's candidate scan only holds a
 * sale for the platform default window, but an item can allow longer; paying out
 * inside that window let a later return refund the customer out of money the vendor
 * had already been paid.
 */
export async function subOrdersInReturnWindow(
  subOrders: DeliveredSubOrder[],
  now: Date = new Date(),
): Promise<Set<string>> {
  const held = new Set<string>();
  if (subOrders.length === 0) return held;

  const items = await OrderItem.findAll({
    where: { subOrderId: { [Op.in]: subOrders.map((sub) => sub.id) } },
    attributes: ['subOrderId', 'returnWindowDays', 'categoryId'],
    include: [
      {
        model: ProductVariant,
        as: 'variant',
        attributes: ['id'],
        include: [{ model: Product, as: 'product', attributes: ['categoryId'] }],
      },
    ],
  });

  const longestBySubOrder = new Map<string, number>();
  for (const item of items) {
    const current = (item as OrderItem & { variant?: { product?: { categoryId?: string | null } } }).variant?.product?.categoryId;
    const days = await soldReturnDays(item, current);
    longestBySubOrder.set(item.subOrderId, Math.max(longestBySubOrder.get(item.subOrderId) ?? 0, days));
  }

  for (const sub of subOrders) {
    const days = longestBySubOrder.get(sub.id) ?? 0;
    if (sub.deliveredAt.getTime() + days * DAY_MS > now.getTime()) held.add(sub.id);
  }
  return held;
}
