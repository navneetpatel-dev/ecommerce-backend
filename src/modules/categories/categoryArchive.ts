import { Op, type Transaction } from 'sequelize';
import { ValidationError } from '@core/errors/ValidationError';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { CATEGORY_STATUS } from '@core/constants/statuses';
import { Category } from '@database/models/category.model';
import { notifyVendorsOfArchivedCategory } from '@modules/notifications/events/listingEvents';
import { categoriesRepository } from './categories.repository';

/**
 * Archiving takes subcategories out of the shop too, so it must be said out loud (`cascade`).
 * Archives the ones below inside `transaction`; run the returned function once it has
 * committed, to tell the vendors whose listings left the shop.
 */
export async function archiveCategoryTree(
  category: { id: string; name: string },
  cascade: boolean | undefined,
  transaction: Transaction,
): Promise<() => void> {
  const below = (await categoriesRepository.findDescendantIds(category.id)).filter((id) => id !== category.id);
  const active = below.length
    ? (await Category.findAll({ where: { id: { [Op.in]: below }, status: CATEGORY_STATUS.ACTIVE }, attributes: ['id'], transaction })).map((row) => row.id)
    : [];
  if (active.length > 0 && !cascade) throw new ValidationError(ERROR_MESSAGES.CATEGORY_ARCHIVE_NEEDS_CASCADE);
  if (active.length > 0) {
    await Category.update({ status: CATEGORY_STATUS.ARCHIVED }, { where: { id: { [Op.in]: below } }, transaction });
  }
  const { id, name } = category;
  return () => void notifyVendorsOfArchivedCategory({ id, name }, [id, ...active]);
}
