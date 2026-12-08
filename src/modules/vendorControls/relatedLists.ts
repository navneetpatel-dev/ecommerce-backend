import { Op } from 'sequelize';
import { z } from 'zod';
import { sequelize } from '@database/models';
import { Order } from '@database/models/order.model';
import { OrderItem } from '@database/models/orderItem.model';
import { Payout } from '@database/models/payout.model';
import { Product } from '@database/models/product.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { SubOrder } from '@database/models/subOrder.model';
import { ORDER_STATUS_VALUES, PAYOUT_STATUS_VALUES, PRODUCT_STATUS_VALUES } from '@core/constants/statuses';
import { buildPaginationMeta, pageLimitQuerySchema, paginationOffset, type PaginationMeta } from '@core/http/pagination';
import { toPlain } from '@core/repository/toPlain';
import { orderReference } from '@modules/orders/orderReference';
import { fromPaise, roundMoney } from '@modules/pricing/money';
import { VENDOR_VISIBLE_ORDER_WHERE } from '@modules/suborders/subOrderTransitions';

/**
 * What the admin's store page lists, and nothing more. The general order and product lists carry
 * addresses, customers, images and categories that these rows never show.
 */
export const VendorOrderListQuery = pageLimitQuerySchema.extend({ status: z.enum(ORDER_STATUS_VALUES).optional() }).strict();
export const VendorProductListQuery = pageLimitQuerySchema.extend({ status: z.enum(PRODUCT_STATUS_VALUES).optional() }).strict();
export const VendorPayoutListQuery = pageLimitQuerySchema.extend({ status: z.enum(PAYOUT_STATUS_VALUES).optional() }).strict();

type Query = { page: number; limit: number; status?: string };
type Paged<T> = { rows: T[]; pagination: PaginationMeta };
type ProductLine = { id: string; name: string; status: string; basePrice: number; sku: string | null; createdAt: Date };
type PayoutLine = { id: string; status: string; amount: number; periodStart: Date; periodEnd: Date; createdAt: Date };

const newestFirst: [string, string][] = [['createdAt', 'DESC'], ['id', 'DESC']];
const where = (vendorId: string, status?: string) => ({ vendorId, ...(status ? { status } : {}) });
const window = ({ page, limit }: Query) => ({ order: newestFirst, limit, offset: paginationOffset(page, limit) });

export async function listVendorOrderRows(vendorId: string, query: Query) {
  const { rows, count } = await SubOrder.findAndCountAll({
    where: where(vendorId, query.status),
    attributes: ['id', 'orderId', 'status', 'subtotalPaise', 'createdAt'],
    // Only the orders the seller can see: an unpaid online order is not theirs yet.
    include: [{ model: Order, as: 'order', attributes: ['createdAt'], where: VENDOR_VISIBLE_ORDER_WHERE, required: true }],
    ...window(query),
  });
  const counts = rows.length
    ? await OrderItem.findAll({
        where: { subOrderId: { [Op.in]: rows.map((row) => row.id) } },
        attributes: ['subOrderId', [sequelize.fn('COUNT', sequelize.col('id')), 'items']],
        group: ['subOrderId'],
        raw: true,
      })
    : [];
  const items = new Map((counts as unknown as { subOrderId: string; items: string }[]).map((c) => [c.subOrderId, Number(c.items)]));
  return {
    rows: rows.map((row) => {
      const plain = toPlain<{ id: string; orderId: string; status: string; subtotalPaise: string | number; order: { createdAt: Date } }>(row);
      return {
        id: plain.id,
        orderId: plain.orderId,
        orderReference: orderReference(plain.orderId),
        status: plain.status,
        subtotal: fromPaise(Number(plain.subtotalPaise)),
        itemCount: items.get(plain.id) ?? 0,
        createdAt: plain.order.createdAt,
      };
    }),
    pagination: buildPaginationMeta(count, query.page, query.limit),
  };
}

export async function listVendorProductRows(vendorId: string, query: Query): Promise<Paged<ProductLine>> {
  const { rows, count } = await Product.findAndCountAll({
    where: where(vendorId, query.status),
    attributes: ['id', 'name', 'status', 'basePrice', 'createdAt'],
    ...window(query),
  });
  const variants = rows.length
    ? await ProductVariant.findAll({
        where: { productId: { [Op.in]: rows.map((row) => row.id) } },
        attributes: ['productId', 'sku'],
        order: [['createdAt', 'ASC'], ['id', 'ASC']],
        raw: true,
      })
    : [];
  const firstSku = new Map<string, string>();
  for (const variant of variants) if (!firstSku.has(variant.productId)) firstSku.set(variant.productId, variant.sku);
  return {
    rows: rows.map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      basePrice: roundMoney(row.basePrice),
      sku: firstSku.get(row.id) ?? null,
      createdAt: row.createdAt,
    })),
    pagination: buildPaginationMeta(count, query.page, query.limit),
  };
}

export async function listVendorPayoutRows(vendorId: string, query: Query): Promise<Paged<PayoutLine>> {
  const { rows, count } = await Payout.findAndCountAll({
    where: where(vendorId, query.status),
    attributes: ['id', 'status', 'amount', 'periodStart', 'periodEnd', 'createdAt'],
    ...window(query),
  });
  return {
    rows: rows.map((row) => ({
      id: row.id,
      status: row.status,
      amount: roundMoney(row.amount),
      periodStart: row.periodStart,
      periodEnd: row.periodEnd,
      createdAt: row.createdAt,
    })),
    pagination: buildPaginationMeta(count, query.page, query.limit),
  };
}
