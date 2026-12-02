import { Op, col, fn, where, UniqueConstraintError, type Transaction } from 'sequelize';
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
  return uniqueSlug(
    base,
    async (slug) =>
      (await Product.count({ where: { slug, ...(excludeId ? { id: { [Op.ne]: excludeId } } : {}) }, paranoid: false, transaction })) > 0,
  );
}

/** A concurrent allocation may take our slug after the availability read. Retry only that conflict. */
export async function withProductSlugRetry<T>(write: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await write();
    } catch (error) {
      if (!(error instanceof UniqueConstraintError) || !Object.hasOwn(error.fields, 'slug') || attempt >= 4) throw error;
      // The managed transaction has rolled back; the next attempt reads a new free address.
    }
  }
}
