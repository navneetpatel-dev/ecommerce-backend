import { Op } from 'sequelize';
import { OrderItem } from '@database/models/orderItem.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { Product } from '@database/models/product.model';
import { soldReturnDays } from '@modules/returns/returnWindow';

const DAY_MS = 24 * 60 * 60 * 1000;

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
