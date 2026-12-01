import { sequelize } from '@database/models';
import { Op, type Transaction } from 'sequelize';
import { Category } from '@database/models/category.model';
import { VendorCategory } from '@database/models/vendorCategory.model';
import { ValidationError } from '@core/errors/ValidationError';
import { CATEGORY_STATUS } from '@core/constants/statuses';
import { ERROR_MESSAGES } from '@core/constants/errors';

export { newVendorSlug as generateSlug } from './vendorBusinessName';

export function normalizeName(value: string | undefined | null): string {
  return (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function detectNameMismatch(panHolderName?: string, bankAccountHolderName?: string): boolean {
  const pan = normalizeName(panHolderName);
  const bank = normalizeName(bankAccountHolderName);
  if (!pan || !bank) return false;
  return pan !== bank;
}

export async function assertCategoriesExist(categoryIds: string[], transaction?: Transaction): Promise<void> {
  if (!transaction) return sequelize.transaction((t) => assertCategoriesExist(categoryIds, t));
  const ids = new Set(categoryIds);
  let pending = [...ids];
  while (pending.length) {
    const found = await Category.findAll({ where: { id: { [Op.in]: pending } }, attributes: ['id', 'parentId'], transaction });
    const next: string[] = [];
    for (const row of found)
      if (row.parentId && !ids.has(row.parentId)) {
        ids.add(row.parentId);
        next.push(row.parentId);
      }
    pending = next;
  }
  const rows = await Category.findAll({
    where: { id: { [Op.in]: [...ids] } },
    attributes: ['id', 'parentId', 'status'],
    order: [['id', 'ASC']],
    transaction,
    lock: transaction.LOCK.SHARE,
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const invalid = () => new ValidationError({ categoryIds: [ERROR_MESSAGES.VENDOR_CATEGORIES_INVALID] });
  for (const selected of new Set(categoryIds)) {
    const seen = new Set<string>();
    let cursor: string | null = selected;
    while (cursor) {
      if (seen.has(cursor)) throw invalid();
      seen.add(cursor);
      const row = byId.get(cursor);
      if (!row || row.status !== CATEGORY_STATUS.ACTIVE) throw invalid();
      cursor = row.parentId;
    }
  }
}

export async function syncVendorCategories(vendorId: string, categoryIds: string[], transaction: Transaction) {
  await VendorCategory.destroy({ where: { vendorId }, transaction, force: true });
  if (categoryIds.length === 0) return;
  await VendorCategory.bulkCreate(
    categoryIds.map((categoryId) => ({ vendorId, categoryId })),
    { transaction },
  );
}

export async function getVendorCategoryIds(vendorId: string, transaction?: Transaction) {
  const links = await VendorCategory.findAll({
    where: { vendorId },
    attributes: ['categoryId'],
    transaction,
  });
  return links.map((link) => link.categoryId);
}
