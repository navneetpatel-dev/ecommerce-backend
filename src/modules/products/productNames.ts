import { Op, col, fn, where, type Transaction } from 'sequelize';
import { ValidationError } from '@core/errors/ValidationError';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { Product } from '@database/models/product.model';
import { uniqueSlug } from '@utils/uniqueSlug';

/**
 * A seller does not list two products under one name. Other sellers may use it: nobody learns
 * what another store sells from a refused name.
 */
export async function assertNameFreeForSeller(
  vendorId: string | null,
  name: string,
  excludeId: string | null,
  transaction: Transaction,
): Promise<void> {
  const taken = await Product.count({
    where: {
      vendorId,
      ...(excludeId ? { id: { [Op.ne]: excludeId } } : {}),
      [Op.and]: [where(fn('lower', col('name')), name.trim().toLowerCase())],
    },
    transaction,
  });
  if (taken > 0) throw new ValidationError(ERROR_MESSAGES.PRODUCT_NAME_EXISTS);
}

/** A page address of its own for a product of this name. */
export function productSlugFor(base: string, excludeId: string | null, transaction: Transaction): Promise<string> {
  return uniqueSlug(base, async (slug) =>
    (await Product.count({ where: { slug, ...(excludeId ? { id: { [Op.ne]: excludeId } } : {}) }, paranoid: false, transaction })) > 0);
}
