import type { Transaction } from 'sequelize';
import { AppError } from '@core/errors/AppError';
import { ERROR_CODES, ERROR_MESSAGES } from '@core/constants/errors';
import { resolveItemAvailability } from '@core/catalog/customerVisibility';
import { PURCHASABLE_PRODUCT_INCLUDE } from '@core/catalog/purchasableInclude';
import { Product } from '@database/models/product.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { markAboveMrp } from '@modules/tax/markAboveMrp';
import { lockCartVariantsAndAssertStock } from './lockCartStock';

type Cart = Parameters<typeof lockCartVariantsAndAssertStock>[0];

/**
 * Listing writes lock the product before its variants. Use the same order here and keep the
 * product locks until the purchase commits, so a successful pause cannot overtake a sale.
 */
export async function lockAndRecheckCart(cart: Cart, transaction: Transaction): Promise<void> {
  const productIds = [...new Set(cart.items.flatMap(({ variant }) => variant?.product?.id ? [variant.product.id] : []))];
  const products = await Product.findAll({
    where: { id: productIds },
    include: PURCHASABLE_PRODUCT_INCLUDE,
    order: [['id', 'ASC']],
    lock: { level: transaction.LOCK.SHARE, of: Product },
    transaction,
  });
  const locked = await lockCartVariantsAndAssertStock(cart, transaction);
  const byId = new Map(products.map((product) => [product.id, product]));
  await markAboveMrp([...locked.values()], (variant) => byId.get((variant as ProductVariant).productId));

  const unavailable = cart.items.flatMap((item) => {
    const variant = locked.get(String(item.variantId))!;
    const product = byId.get(variant.productId) as (Product & { vendor?: { status?: string } }) | undefined;
    const { isAvailable, unavailableReason } = resolveItemAvailability({
      product,
      vendor: product?.vendor,
      stock: Number(variant.stock),
      quantity: Number(item.quantity),
      aboveMrp: variant.aboveMrp,
    });
    if (isAvailable) {
      // Replace both association properties and Sequelize's serialized association values.
      const fresh = Object.assign(variant, { product });
      if (typeof variant.setDataValue === 'function') variant.setDataValue('product' as never, product as never);
      item.variant = fresh;
      if ('setDataValue' in item)
        (item as import('@database/models/cartItem.model').CartItem).setDataValue('variant' as never, fresh as never);
      return [];
    }
    return [
      {
        cartItemId: item.id,
        variantId: item.variantId,
        productName: product?.name ?? null,
        unavailableReason,
        availableQuantity: Math.max(0, Number(variant.stock)),
      },
    ];
  });
  if (unavailable.length > 0) {
    throw new AppError(ERROR_MESSAGES.ITEMS_UNAVAILABLE, 422, ERROR_CODES.ITEMS_UNAVAILABLE, { items: unavailable });
  }
}
