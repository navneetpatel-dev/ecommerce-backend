import { Op, type WhereOptions, type OrderItem as SortItem } from 'sequelize';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { Product } from '@database/models/product.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { Vendor } from '@database/models/vendor.model';
import { escapeLikePattern } from '@modules/search/search.utils';
import { settingsService } from '@modules/settings/settings.service';
import type { StockListQuery } from './inventory.dto';

export type StockLevel = 'OUT_OF_STOCK' | 'CRITICAL' | 'LOW' | 'OK';

export function stockLevelOf(variant: { stock: number; lowStockAt: number }, criticalUnits: number): StockLevel {
  const stock = Number(variant.stock);
  if (stock <= 0) return 'OUT_OF_STOCK';
  if (stock <= criticalUnits) return 'CRITICAL';
  return stock <= Number(variant.lowStockAt) ? 'LOW' : 'OK';
}

/** The units at or under which stock counts as critical, as the platform has set it. */
export const criticalUnits = async (): Promise<number> => (await settingsService.getPlatformSettings()).criticalStockUnits;

/** A level and everything worse: "critical" includes sold out, "low" includes both. */
function atLevel(level: StockListQuery['level'], critical: number): WhereOptions[] {
  if (!level) return [];
  if (level === 'OUT_OF_STOCK') return [{ stock: { [Op.lte]: 0 } }];
  if (level === 'CRITICAL') return [{ stock: { [Op.lte]: critical } }];
  return [{ [Op.or]: [{ stock: { [Op.lte]: critical } }, { stock: { [Op.lte]: { [Op.col]: 'ProductVariant.lowStockAt' } } }] }];
}

/** One page of every variant of existing listings (a seller's, or the platform's), with its level. */
export async function listStock(query: StockListQuery & { vendorId?: string }) {
  const critical = await criticalUnits();
  const term = query.search ? escapeLikePattern(query.search) : '';
  const conditions = [
    ...atLevel(query.level, critical),
    ...(term ? [{ [Op.or]: [{ sku: { [Op.iLike]: `%${term}%` } }, { '$product.name$': { [Op.iLike]: `%${term}%` } }] }] : []),
  ];
  const sort: SortItem =
    query.sort === 'name_asc' ? [{ model: Product, as: 'product' }, 'name', 'ASC'] : ['stock', query.sort === 'stock_desc' ? 'DESC' : 'ASC'];
  const { rows, count } = await ProductVariant.findAndCountAll({
    where: { [Op.and]: conditions },
    include: [{
      model: Product,
      as: 'product',
      required: true,
      attributes: ['id', 'name', 'slug', 'vendorId', 'status'],
      where: { ...(query.status ? { status: query.status } : {}), ...(query.vendorId ? { vendorId: query.vendorId } : {}) },
      include: [{ model: Vendor, as: 'vendor', required: false, attributes: ['id', 'businessName'], paranoid: false }],
    }],
    order: [sort, ['id', 'ASC']],
    limit: query.limit,
    offset: paginationOffset(query.page, query.limit),
    distinct: true,
    col: 'id',
    subQuery: false,
  });
  const variants = rows.map((row) => ({ ...row.get({ plain: true }), stockLevel: stockLevelOf(row, critical) }));
  return { variants, criticalUnits: critical, pagination: buildPaginationMeta(count, query.page, query.limit) };
}
