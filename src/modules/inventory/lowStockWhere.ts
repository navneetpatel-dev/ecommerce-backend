import { Op, Sequelize, type FindOptions, type WhereOptions } from 'sequelize';
import { PRODUCT_STATUS } from '@core/constants/statuses';
import { Product } from '@database/models/product.model';
import { escapeLikePattern } from '@modules/search/search.utils';

export const DEFAULT_CRITICAL_UNITS = 5;

export type LowStockLevel = 'OUT_OF_STOCK' | 'CRITICAL';

/** Listings whose stock is worth chasing: on sale, paused or waiting for approval. Not drafts. */
const STOCKED_STATUSES = [PRODUCT_STATUS.LIVE, PRODUCT_STATUS.PAUSED, PRODUCT_STATUS.PENDING_APPROVAL];

/**
 * Which variants are low on stock, for the inventory list, the daily digest and the weekly
 * summary alike: at or under each variant's own alert level (or `threshold` when one is asked
 * for), on listings that are published or about to be. `level` narrows further: out of stock,
 * or at the platform's critical level (`criticalUnits`, from its settings) or fewer.
 */
export function lowStockQuery(
  options: { threshold?: number; vendorId?: string; search?: string; level?: LowStockLevel; criticalUnits?: number } = {},
): Pick<FindOptions, 'where' | 'include'> {
  const { threshold, vendorId, search, level, criticalUnits = DEFAULT_CRITICAL_UNITS } = options;
  const conditions: WhereOptions[] = [
    threshold === undefined
      ? (Sequelize.where(Sequelize.col('ProductVariant.stock'), Op.lte, Sequelize.col('ProductVariant.lowStockAt')) as never)
      : { stock: { [Op.lte]: threshold } },
  ];
  if (level) conditions.push({ stock: { [Op.lte]: level === 'OUT_OF_STOCK' ? 0 : criticalUnits } });
  const term = search ? escapeLikePattern(search) : '';
  if (term) {
    conditions.push({ [Op.or]: [{ sku: { [Op.iLike]: `%${term}%` } }, { '$product.name$': { [Op.iLike]: `%${term}%` } }] });
  }
  return {
    where: { [Op.and]: conditions },
    include: [
      {
        model: Product,
        as: 'product' as const,
        required: true,
        attributes: ['id', 'name', 'slug', 'vendorId', 'status'],
        where: { status: { [Op.in]: STOCKED_STATUSES }, ...(vendorId ? { vendorId } : {}) },
      },
    ],
  };
}
