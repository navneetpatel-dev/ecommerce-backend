import { z } from 'zod';
import { PRODUCT_FIELD_LIMITS } from '@core/constants/product';
import { ValidationError } from '@core/errors/ValidationError';
import { ProductVariant } from '@database/models/productVariant.model';
import type { Transaction } from 'sequelize';

export const productMoney = z.number().min(1).max(PRODUCT_FIELD_LIMITS.PRICE_MAX).multipleOf(0.01);

/** Also guard legacy/database-imported rows before they can be published. */
export async function assertPublishablePrices(
  product: { id: string; basePrice: unknown; compareAtPrice: unknown },
  transaction: Transaction,
) {
  const variants = await ProductVariant.findAll({ where: { productId: product.id }, attributes: ['price'], transaction });
  const prices = [product.basePrice, ...variants.map((variant) => variant.price)];
  if (product.compareAtPrice != null) prices.push(product.compareAtPrice);
  if (prices.some((value) => !productMoney.safeParse(Number(value)).success)) {
    throw new ValidationError('Prices must be at least ₹1 and have at most two decimal places.');
  }
}
