import { QueryTypes, type Transaction } from 'sequelize';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { toPlain } from '@core/repository/toPlain';
import { sequelize } from '@database/models';
import { CategoryAttribute } from '@database/models/categoryAttribute.model';
import { attributeFilterKey, isReservedFilterName } from './attributeFilterKey';
import { categoriesRepository } from './categories.repository';
import type { CreateCategoryAttributeRequest, UpdateCategoryAttributeRequest } from './categories.dto';

/** The filter attributes of a category (`categoriesService` exposes these). */

/** A filter attribute as the API sends it. */
export type SerializedAttribute = {
  id: string;
  categoryId: string;
  name: string;
  type: string;
  options: unknown[];
  displayOrder: number;
  filterKey: string;
};

const withKey = (row: CategoryAttribute): SerializedAttribute => {
  const plain = toPlain<Omit<SerializedAttribute, 'filterKey'>>(row);
  return { ...plain, filterKey: attributeFilterKey(plain.name) };
};

async function requireCategory(categoryId: string) {
  if (!(await categoriesRepository.findById(categoryId))) throw new NotFoundError('Category');
}

/** A usable name: not a word the listing's address already uses, and unlike every other filter here. */
async function assertNameFree(categoryId: string, name: string, excludeId?: string) {
  const key = attributeFilterKey(name);
  if (!key) throw new ValidationError({ name: [ERROR_MESSAGES.CATEGORY_ATTRIBUTE_NAME_PLAIN] });
  if (isReservedFilterName(name)) throw new ValidationError({ name: [ERROR_MESSAGES.CATEGORY_ATTRIBUTE_NAME_RESERVED] });
  const others = await CategoryAttribute.findAll({ where: { categoryId }, attributes: ['id', 'name'] });
  if (others.some((other) => other.id !== excludeId && attributeFilterKey(other.name) === key)) {
    throw new ValidationError(ERROR_MESSAGES.CATEGORY_ATTRIBUTE_EXISTS);
  }
}

export async function listAttributes(categoryId: string) {
  await requireCategory(categoryId);
  const rows = await CategoryAttribute.findAll({ where: { categoryId }, order: [['displayOrder', 'ASC'], ['name', 'ASC']] });
  return rows.map(withKey);
}

export async function createAttribute(categoryId: string, data: CreateCategoryAttributeRequest) {
  await requireCategory(categoryId);
  await assertNameFree(categoryId, data.name);
  return withKey(await CategoryAttribute.create({
    categoryId,
    name: data.name,
    type: data.type,
    options: data.options ?? [],
    displayOrder: data.displayOrder ?? 0,
  }));
}

/**
 * The categories whose variants use this category's filter: itself and those below, except any
 * subtree that defines a filter of that name for itself.
 */
async function categoriesUsingFilter(categoryId: string, filterKey: string, transaction: Transaction): Promise<string[]> {
  const subtree = await categoriesRepository.findDescendantIds(categoryId);
  const own = await CategoryAttribute.findAll({ where: { categoryId: subtree }, attributes: ['categoryId', 'name'], transaction });
  const overridden = new Set<string>();
  for (const row of own) {
    if (row.categoryId === categoryId || attributeFilterKey(row.name) !== filterKey) continue;
    for (const id of await categoriesRepository.findDescendantIds(row.categoryId)) overridden.add(id);
  }
  return subtree.filter((id) => !overridden.has(id));
}

/** Renames the option on every variant that used the filter, so shoppers' filtering still finds them. */
async function renameVariantOption(categoryIds: string[], from: string, to: string, transaction: Transaction) {
  await sequelize.query(
    `UPDATE product_variants pv SET "updatedAt" = NOW(), attributes = (
       SELECT jsonb_object_agg(CASE WHEN LOWER(entry.key) = LOWER(:from) THEN :to ELSE entry.key END, entry.value)
       FROM jsonb_each(pv.attributes) entry)
     FROM products p
     WHERE p.id = pv."productId" AND p."categoryId" IN (:categoryIds) AND jsonb_typeof(pv.attributes) = 'object'
       AND EXISTS (SELECT 1 FROM jsonb_object_keys(pv.attributes) used WHERE LOWER(used) = LOWER(:from))`,
    { replacements: { categoryIds, from, to }, type: QueryTypes.UPDATE, transaction },
  );
}

export async function updateAttribute(categoryId: string, attributeId: string, data: UpdateCategoryAttributeRequest) {
  const attribute = await CategoryAttribute.findOne({ where: { id: attributeId, categoryId } });
  if (!attribute) throw new NotFoundError('CategoryAttribute');
  const before = attribute.name;
  const renamed = data.name !== undefined && data.name !== before;
  if (renamed) await assertNameFree(categoryId, data.name!, attributeId);

  await sequelize.transaction(async (t) => {
    const users = renamed ? await categoriesUsingFilter(categoryId, attributeFilterKey(before), t) : [];
    await attribute.update({
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.type !== undefined ? { type: data.type } : {}),
      ...(data.options !== undefined ? { options: data.options } : {}),
      ...(data.displayOrder !== undefined ? { displayOrder: data.displayOrder } : {}),
    }, { transaction: t });
    if (users.length) await renameVariantOption(users, before, data.name!, t);
  });
  return withKey(attribute);
}

/** `orderedIds` is every filter of the category, each once. */
export async function reorderAttributes(categoryId: string, orderedIds: string[]) {
  await requireCategory(categoryId);
  return sequelize.transaction(async (t) => {
    const rows = await CategoryAttribute.findAll({ where: { categoryId }, transaction: t });
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    if (new Set(orderedIds).size !== orderedIds.length || orderedIds.length !== rows.length || !orderedIds.every((id) => byId.has(id))) {
      throw new ValidationError(ERROR_MESSAGES.CATEGORY_REORDER_INCOMPLETE);
    }
    for (const [index, id] of orderedIds.entries()) await byId.get(id)!.update({ displayOrder: index }, { transaction: t });
    return { orderedIds };
  });
}

export async function deleteAttribute(categoryId: string, attributeId: string) {
  const attribute = await CategoryAttribute.findOne({ where: { id: attributeId, categoryId } });
  if (!attribute) throw new NotFoundError('CategoryAttribute');
  await attribute.destroy();
  return attribute.name;
}
