import { createHash } from 'node:crypto';
import type { Transaction } from 'sequelize';
import { AppError } from '@core/errors/AppError';
import { ProductVariant } from '@database/models/productVariant.model';
import { ProductImage } from '@database/models/productImage.model';
import { ProductCategory } from '@database/models/productCategory.model';

const FIELDS = ['name', 'description', 'categoryId', 'basePrice', 'compareAtPrice', 'brand', 'tags', 'highlights', 'specs', 'deliveryNote', 'returnNote', 'warrantyMonths', 'warrantyType', 'hsnCode', 'seoTitle', 'seoDescription', 'videoUrl', 'sizeChartUrl', 'codEnabled', 'status', 'pausedAt', 'updatedAt'];
const VARIANT_FIELDS = ['id', 'sku', 'attributes', 'price', 'weightGrams'];
const IMAGE_FIELDS = ['id', 'url', 'isPrimary', 'variantId'];

type Row = Record<string, unknown>;
function canonical(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value ?? null;
}
const pick = (row: Row, fields: string[]) => Object.fromEntries(fields.map((field) => [field, row[field] ?? null]));
const rows = (items: unknown, fields: string[]) => (Array.isArray(items) ? items : []).map((row: Row) => pick(row, fields)).sort((a, b) => String(a.id).localeCompare(String(b.id)));

export function productReviewRevision(product: object): string {
  const row = product as Row;
  return createHash('sha256').update(JSON.stringify(canonical({ ...pick(row, FIELDS), variants: rows(row.variants, VARIANT_FIELDS), images: rows(row.images, IMAGE_FIELDS), secondaryCategories: rows(row.secondaryCategories, ['id']) }))).digest('hex');
}

/** Caller holds the product lock, shared with every listing edit. */
export async function assertReviewedRevision(product: { id: string; get(options: { plain: true }): object }, expected: string | undefined, transaction: Transaction): Promise<void> {
  if (!expected) return; // Internal callers; HTTP moderation requires a revision.
  const [variants, images, secondaryCategories] = await Promise.all([
    ProductVariant.findAll({ where: { productId: product.id }, transaction }),
    ProductImage.findAll({ where: { productId: product.id }, transaction }),
    ProductCategory.findAll({ where: { productId: product.id }, attributes: ['categoryId'], transaction }),
  ]);
  const plain = (items: Array<{ get(options: { plain: true }): object }>) => items.map((row) => row.get({ plain: true }));
  if (productReviewRevision({ ...product.get({ plain: true }), variants: plain(variants), images: plain(images), secondaryCategories: secondaryCategories.map((row) => ({ id: row.categoryId })) }) !== expected) {
    throw new AppError('This listing changed since you loaded it. Reload and review the latest version.', 409, 'PRODUCT_REVIEW_STALE');
  }
}
