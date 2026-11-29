import { Op, type Transaction } from 'sequelize';
import { CATEGORY_ATTRIBUTE_TYPE } from '@core/constants/statuses';
import { ValidationError } from '@core/errors/ValidationError';
import { CategoryAttribute } from '@database/models/categoryAttribute.model';
import { attributeFilterKey } from './attributeFilterKey';
import { facetOptionValues } from './facetOptions';
import { categoriesService } from './categories.service';

type Options = Record<string, string>;

/** One option a category's variants may carry: its name, and its only values when it fixes them. */
export type VariantOption = { name: string; choices: string[] };

/**
 * The filters of a category and those above it, by filter key. The nearest category's spelling
 * wins; choices are every fixed value any of them offers (none: the vendor types the value).
 */
async function variantFilters(categoryId: string, transaction?: Transaction): Promise<Map<string, VariantOption>> {
  const found = new Map<string, VariantOption>();
  const chain = await categoriesService.walkCategoryAncestors(categoryId, transaction);
  if (chain.length === 0) return found;
  const ids = chain.map((category) => category.id);
  const defined = await CategoryAttribute.findAll({
    where: { categoryId: { [Op.in]: ids } },
    attributes: ['name', 'type', 'options', 'categoryId'],
    order: [['displayOrder', 'ASC'], ['name', 'ASC']],
    transaction,
  });
  defined.sort((a, b) => ids.indexOf(a.categoryId) - ids.indexOf(b.categoryId));
  for (const filter of defined) {
    const key = attributeFilterKey(filter.name);
    const option = found.get(key) ?? { name: filter.name, choices: [] };
    const known = new Set(option.choices.map((choice) => choice.toLowerCase()));
    if (filter.type !== CATEGORY_ATTRIBUTE_TYPE.RANGE) {
      option.choices.push(...facetOptionValues(filter).filter((choice) => !known.has(choice.toLowerCase())));
    }
    found.set(key, option);
  }
  return found;
}

/** What the product form offers for a variant of a product in this category. */
export async function variantOptionChoices(categoryId: string): Promise<VariantOption[]> {
  return [...(await variantFilters(categoryId)).values()];
}

/**
 * A variant's options as the category's filters (and those above it) spell them, so that what a
 * vendor types matches what shoppers filter by: "colour: red" becomes "Colour: Red". A filter with
 * fixed choices takes only those; a value the variant already had (`current`) may stay. Options
 * the category does not define are kept as typed.
 */
export async function canonicalVariantOptions(
  categoryId: string,
  options: Options,
  transaction?: Transaction,
  current: Options = {},
): Promise<Options> {
  if (Object.keys(options).length === 0) return options;
  const filters = await variantFilters(categoryId, transaction);
  const had = new Map(Object.entries(current).map(([name, value]) => [attributeFilterKey(name), value]));
  const refused: string[] = [];

  const result = Object.entries(options).map(([name, value]) => {
    const key = attributeFilterKey(name);
    const filter = filters.get(key);
    if (!filter) return [name, value];
    const match = filter.choices.find((choice) => choice.toLowerCase() === value.trim().toLowerCase());
    if (!match && filter.choices.length && had.get(key) !== value) refused.push(`${filter.name} must be one of: ${filter.choices.join(', ')}`);
    return [filter.name, match ?? value];
  });
  if (refused.length) throw new ValidationError({ attributes: refused });
  return Object.fromEntries(result);
}
