import { Op } from 'sequelize';
import { AdminNote } from '@database/models/adminNote.model';
import { CartItem } from '@database/models/cartItem.model';
import { Coupon } from '@database/models/coupon.model';
import { Order } from '@database/models/order.model';
import { OrderItem } from '@database/models/orderItem.model';
import { Payout } from '@database/models/payout.model';
import { Product } from '@database/models/product.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { SubOrder } from '@database/models/subOrder.model';
import { Vendor } from '@database/models/vendor.model';
import { VendorDocument } from '@database/models/vendorDocument.model';
import { toPlain } from '@core/repository/toPlain';

/** What the log rows of one page point at. Each set becomes at most one query. */
export type ActivityRefs = {
  orders: Set<string>;
  variants: Set<string>;
  cartItems: Set<string>;
  products: Set<string>;
  coupons: Set<string>;
  notes: Set<string>;
  documents: Set<string>;
  payouts: Set<string>;
};

export const emptyRefs = (): ActivityRefs => ({
  orders: new Set(),
  variants: new Set(),
  cartItems: new Set(),
  products: new Set(),
  coupons: new Set(),
  notes: new Set(),
  documents: new Set(),
  payouts: new Set(),
});

type Named = { businessName?: string } | null | undefined;
export type VariantRow = { id: string; sku: string; product?: { name: string; vendor?: Named } | null };
export type CartItemRow = { id: string; variantId: string; quantity: number };
export type ProductRow = { id: string; name: string; status: string; vendor?: Named };
export type OrderRow = {
  id: string;
  status: string;
  paymentStatus: string;
  paymentMethod: string | null;
  totalAmount: string | number;
  discountTotal: string | number | null;
  subOrders?: {
    vendor?: Named;
    items?: { productName: string; quantity: number; lineTotal: string | number | null; variant?: { sku: string } | null }[];
  }[];
};
export type CouponRow = { code: string; status: string; type: string; value: string | number | null; endDate: Date; usedCount: number };
export type NoteRow = { id: string; body: string };
export type DocumentRow = { id: string; type: string; verified: boolean; rejectionReason: string | null; expiresAt: string | null };
export type PayoutRow = { id: string; amount: string | number; status: string; periodStart: Date; periodEnd: Date; paymentReferenceNumber: string | null };

/** Removed and deleted records still have to be named in their history, so every query reads them too. */
const withRemoved = { paranoid: false } as const;
const seller = { model: Vendor, as: 'vendor', attributes: ['businessName'], ...withRemoved };

async function find<T>(ids: Set<string>, query: (list: string[]) => Promise<unknown[]>, key = 'id'): Promise<Map<string, T>> {
  if (!ids.size) return new Map();
  const found = await query([...ids]);
  return new Map(found.map((row) => {
    const plain = toPlain<T & Record<string, string>>(row);
    return [plain[key] as string, plain];
  }));
}

export async function loadActivityRecords(refs: ActivityRefs) {
  const cartItems = await find<CartItemRow>(refs.cartItems, (ids) =>
    CartItem.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'variantId', 'quantity'], ...withRemoved }),
  );
  const variantIds = new Set([...refs.variants, ...[...cartItems.values()].map((item) => item.variantId)]);
  const [variants, products, orders, coupons, notes, documents, payouts] = await Promise.all([
    find<VariantRow>(variantIds, (ids) =>
      ProductVariant.findAll({
        where: { id: { [Op.in]: ids } },
        attributes: ['id', 'sku'],
        include: [{ model: Product, as: 'product', attributes: ['name'], include: [seller], ...withRemoved }],
        ...withRemoved,
      }),
    ),
    find<ProductRow>(refs.products, (ids) =>
      Product.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'name', 'status'], include: [seller], ...withRemoved }),
    ),
    find<OrderRow>(refs.orders, (ids) =>
      Order.findAll({
        where: { id: { [Op.in]: ids } },
        attributes: ['id', 'status', 'paymentStatus', 'paymentMethod', 'totalAmount', 'discountTotal'],
        include: [
          {
            model: SubOrder,
            as: 'subOrders',
            attributes: ['id'],
            include: [
              seller,
              {
                model: OrderItem,
                as: 'items',
                attributes: ['id', 'productName', 'quantity', 'lineTotal'],
                include: [{ model: ProductVariant, as: 'variant', attributes: ['sku'], ...withRemoved }],
              },
            ],
          },
        ],
        ...withRemoved,
      }),
    ),
    find<CouponRow>(refs.coupons, (codes) => Coupon.findAll({ where: { code: { [Op.in]: codes } }, ...withRemoved }), 'code'),
    find<NoteRow>(refs.notes, (ids) => AdminNote.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'body'], ...withRemoved })),
    find<DocumentRow>(refs.documents, (ids) => VendorDocument.findAll({ where: { id: { [Op.in]: ids } }, ...withRemoved })),
    find<PayoutRow>(refs.payouts, (ids) => Payout.findAll({ where: { id: { [Op.in]: ids } }, ...withRemoved })),
  ]);
  return { cartItems, variants, products, orders, coupons, notes, documents, payouts };
}

export type ActivityRecords = Awaited<ReturnType<typeof loadActivityRecords>>;
