import type { Transaction } from 'sequelize';
import { ValidationError } from '@core/errors/ValidationError';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { CATEGORY_STATUS, PRODUCT_STATUS } from '@core/constants/statuses';
import { Product } from '@database/models/product.model';
import { ProductImage } from '@database/models/productImage.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { toPaise } from '@modules/pricing/money';
import { isApprovedListing } from './productReview';

/**
 * A listing on sale, or waiting to be approved, keeps at least one variant and one image: without
 * them it cannot be bought or shown. Call before removing one, inside the removing transaction;
 * the product row is locked so two removals cannot each take "the other one".
 */
export async function assertNotLastOfListing(
  productId: string,
  kind: 'variant' | 'image',
  transaction: Transaction,
): Promise<void> {
  const product = await Product.findByPk(productId, {
    attributes: ['id', 'status'],
    transaction,
    lock: transaction.LOCK?.UPDATE,
  });
  if (!product || !(isApprovedListing(product.status) || product.status === PRODUCT_STATUS.PENDING_APPROVAL)) return;
  const options = { where: { productId }, transaction };
  const count = kind === 'variant' ? await ProductVariant.count(options) : await ProductImage.count(options);
  if (count > 1) return;
  throw new ValidationError(kind === 'variant' ? ERROR_MESSAGES.PRODUCT_LAST_VARIANT : ERROR_MESSAGES.PRODUCT_LAST_IMAGE);
}

/**
 * A product with variants is priced by them (its listed price is their lowest), so a different
 * price for the product itself would be dropped: say so instead of answering as if it was saved.
 */
export async function assertPriceIsEditable(
  product: { id: string; basePrice: unknown },
  basePrice: number | null | undefined,
  transaction: Transaction,
): Promise<void> {
  if (basePrice == null || toPaise(basePrice) === toPaise(Number(product.basePrice))) return;
  if ((await ProductVariant.count({ where: { productId: product.id }, transaction })) === 0) return;
  throw new ValidationError({ basePrice: [ERROR_MESSAGES.PRODUCT_PRICE_FROM_VARIANTS] });
}

/**
 * Why an approved or waiting listing cannot be bought although its status does not say so:
 * its category was archived. Null when nothing of the kind applies, or the category is unknown.
 */
export function offSaleReason(status: string | undefined, category: { status?: string } | null | undefined): 'CATEGORY_ARCHIVED' | null {
  const waiting = status === PRODUCT_STATUS.PENDING_APPROVAL;
  if (!status || !(isApprovedListing(status) || waiting)) return null;
  return category?.status === CATEGORY_STATUS.ARCHIVED ? 'CATEGORY_ARCHIVED' : null;
}

type Created = { id?: string; createdAt?: Date | string | null };

/** Oldest first; rows made in the same instant keep a fixed order by id. */
export const byCreation = (a: Created, b: Created): number =>
  new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime() || String(a.id).localeCompare(String(b.id));

/** The slug a deleted product is left with, so that its name can be used again. */
export const deletedSlug = (product: { id: string; slug: string }) =>
  `${product.slug.slice(0, 220)}--deleted-${product.id.slice(0, 8)}`;
