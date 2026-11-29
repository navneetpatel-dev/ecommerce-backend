import { Product } from '@database/models/product.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { StockAlert } from '@database/models/stockAlert.model';

export type WaitingAlert = {
  id: string;
  variantId: string;
  options: Record<string, string>;
  product: { id: string; name: string; slug: string };
  createdAt: Date;
};

/** The shopper's alerts still waiting, newest first, with what each is about. */
export async function myStockAlerts(userId: string): Promise<WaitingAlert[]> {
  const alerts = await StockAlert.findAll({ where: { userId, notifiedAt: null }, order: [['createdAt', 'DESC']] });
  const variants = await ProductVariant.findAll({
    where: { id: alerts.map((alert) => alert.variantId) },
    attributes: ['id', 'attributes'],
    include: [{ model: Product, as: 'product', attributes: ['id', 'name', 'slug'] }],
  });
  const byId = new Map(variants.map((variant) => [variant.id, variant] as const));
  return alerts.flatMap((alert) => {
    const variant = byId.get(alert.variantId);
    const product = (variant as (ProductVariant & { product?: Product }) | undefined)?.product;
    // A removed option or product will never come back: nothing is waiting for it.
    if (!variant || !product) return [];
    return [{
      id: String(alert.id),
      variantId: alert.variantId,
      options: variant.attributes ?? {},
      product: { id: String(product.id), name: product.name, slug: product.slug },
      createdAt: alert.createdAt as Date,
    }];
  });
}
