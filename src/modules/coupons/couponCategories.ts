import type { Transaction } from 'sequelize';
import { loadCategoryTree } from '@core/catalog/categoryTree';
import type { Coupon } from '@database/models/coupon.model';
import type { CartLineForCoupon } from './coupon.utils';

/** Whether the coupon's scope or exclusions name categories, so lines need their parents. */
function usesCategories(coupon: Coupon): boolean {
  return coupon.applicableScope?.type?.toLowerCase() === 'category' || Boolean(coupon.excludedItems?.categoryIds?.length);
}

/**
 * Records each line's category and its parents, which is what a coupon's category scope and
 * exclusions are matched against. Lines that already carry it are left alone. Pass `coupon`
 * to skip the lookup when that coupon names no category.
 */
export async function withCategoryLineage(
  lines: CartLineForCoupon[],
  options: { coupon?: Coupon; transaction?: Transaction } = {},
): Promise<CartLineForCoupon[]> {
  if (options.coupon && !usesCategories(options.coupon)) return lines;
  if (lines.every((line) => !line.categoryId || line.categoryLineage)) return lines;
  const tree = await loadCategoryTree(options.transaction);
  return lines.map((line) =>
    line.categoryId ? { ...line, categoryLineage: tree.selfAndAncestors(line.categoryId) } : line,
  );
}
