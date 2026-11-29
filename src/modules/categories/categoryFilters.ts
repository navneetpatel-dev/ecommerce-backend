import { Op, QueryTypes, Sequelize } from 'sequelize';
import { CATEGORY_STATUS } from '@core/constants/statuses';
import { sequelize } from '@database/models';
import { Category } from '@database/models/category.model';
import { CategoryAttribute } from '@database/models/categoryAttribute.model';
import { Product } from '@database/models/product.model';
import { buildListWhere } from '@modules/products/products.repository';
import { attributeFilterKey } from './attributeFilterKey';
import { facetOptionValues } from './facetOptions';
import { categoriesRepository } from './categories.repository';
import { categoriesService } from './categories.service';

/** One filter of a category page: every category's attribute of that name, merged. */
export type CategoryFilter = {
  id: string;
  name: string;
  filterKey: string;
  type: string;
  options: string[];
  /** The lower-cased spellings variant options may use for it. */
  names: string[];
};

/** What the shopper has narrowed the page to besides the filters themselves. */
export type ListingNarrowing = { minPrice?: number; maxPrice?: number; rating?: number; inStock?: boolean; search?: string };

type Selected = Record<string, string[]>;

/**
 * The filters of a category page: its own, those inherited from the categories above it, and
 * those of the subcategories whose products it also lists. The nearest definition names them.
 */
export async function categoryFilters(categoryId: string): Promise<CategoryFilter[]> {
  const chain = (await categoriesService.walkCategoryAncestors(categoryId)).map((category) => category.id);
  const below = (await categoriesRepository.findDescendantIds(categoryId)).filter((id) => id !== categoryId);
  const open = below.length
    ? (await Category.findAll({ where: { id: { [Op.in]: below }, status: CATEGORY_STATUS.ACTIVE }, attributes: ['id'] })).map((row) => row.id)
    : [];
  const ids = [...chain, ...open];
  const rows = await CategoryAttribute.findAll({
    where: { categoryId: { [Op.in]: ids } },
    order: [['displayOrder', 'ASC'], ['name', 'ASC']],
  });
  rows.sort((a, b) => ids.indexOf(a.categoryId) - ids.indexOf(b.categoryId));

  const filters = new Map<string, CategoryFilter>();
  for (const attribute of rows) {
    const filterKey = attributeFilterKey(attribute.name);
    const spelling = attribute.name.toLowerCase();
    const known = filters.get(filterKey);
    if (!known) {
      const { id, name, type } = attribute;
      filters.set(filterKey, { id, name, filterKey, type, options: facetOptionValues(attribute), names: [spelling] });
      continue;
    }
    const have = new Set(known.options.map((value) => value.toLowerCase()));
    known.options.push(...facetOptionValues(attribute).filter((value) => !have.has(value.toLowerCase())));
    if (!known.names.includes(spelling)) known.names.push(spelling);
  }
  return [...filters.values()];
}

const quoted = (values: string[]) => values.map((value) => sequelize.escape(value.toLowerCase())).join(', ');

/** A product matches when one of its variants has one of the chosen values (AND across filters). */
function filterLiterals(filters: CategoryFilter[], selected: Selected, except?: string) {
  const byKey = new Map(filters.map((filter) => [filter.filterKey, filter] as const));
  return Object.entries(selected).flatMap(([key, values]) => {
    const filter = byKey.get(key);
    if (!filter || key === except || !values?.length) return [];
    // Option names match whatever the capitals; a value is a string or a list of strings.
    return [Sequelize.literal(`EXISTS (
      SELECT 1 FROM product_variants pv
        CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(pv.attributes) = 'object' THEN pv.attributes ELSE '{}'::jsonb END) opt
        CROSS JOIN LATERAL jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(opt.value) = 'array' THEN opt.value ELSE jsonb_build_array(opt.value) END) chosen
      WHERE pv."productId" = "Product"."id" AND pv."deletedAt" IS NULL
        AND LOWER(opt.key) IN (${quoted(filter.names)}) AND LOWER(chosen) IN (${quoted(values)})
    )`)];
  });
}

/** Shoppers' product ids under these categories matching the narrowing and these conditions. */
async function visibleIds(categoryIds: string[], narrowing: ListingNarrowing, conditions: unknown[]): Promise<string[]> {
  const where = buildListWhere({ ...narrowing, categoryIds, sellableOnly: true, limit: 0, offset: 0 });
  where[Op.and] = [...((where[Op.and] as unknown[] | undefined) ?? []), ...conditions];
  const rows = await Product.scope('customerVisible').findAll({ attributes: ['id'], where });
  return rows.map((row) => row.id);
}

/** How many of these products come in each value of a filter. */
async function valueCounts(productIds: string[], filter: CategoryFilter): Promise<Map<string, number>> {
  if (!productIds.length) return new Map();
  const rows = await sequelize.query<{ value: string; count: number }>(
    `SELECT LOWER(chosen) AS value, COUNT(DISTINCT pv."productId")::int AS count
     FROM product_variants pv
       CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(pv.attributes) = 'object' THEN pv.attributes ELSE '{}'::jsonb END) opt
       CROSS JOIN LATERAL jsonb_array_elements_text(
         CASE WHEN jsonb_typeof(opt.value) = 'array' THEN opt.value ELSE jsonb_build_array(opt.value) END) chosen
     WHERE pv."deletedAt" IS NULL AND pv."productId" IN (:productIds) AND LOWER(opt.key) IN (:names)
     GROUP BY 1`,
    { replacements: { productIds, names: filter.names }, type: QueryTypes.SELECT },
  );
  return new Map(rows.map((row) => [row.value, row.count]));
}

/**
 * Each filter's options with how many products choosing it would show, given everything else
 * chosen. Options with none are returned disabled, not hidden.
 */
export async function categoryFacets(categoryId: string, selected: Selected, narrowing: ListingNarrowing = {}) {
  const filters = await categoryFilters(categoryId);
  const categoryIds = await categoriesRepository.findDescendantIds(categoryId);
  // Filters the shopper has not chosen from all count over the same products.
  const matches = new Map<string, Promise<string[]>>();
  return Promise.all(filters.map(async (filter) => {
    const except = selected[filter.filterKey]?.length ? filter.filterKey : '';
    if (!matches.has(except)) matches.set(except, visibleIds(categoryIds, narrowing, filterLiterals(filters, selected, except)));
    const counts = await valueCounts(await matches.get(except)!, filter);
    const options = filter.options.map((value) => {
      const count = counts.get(value.toLowerCase()) ?? 0;
      return { value, count, disabled: count === 0 };
    });
    return { id: filter.id, name: filter.name, filterKey: filter.filterKey, type: filter.type, options };
  }));
}

/**
 * Product IDs in these categories matching the chosen filters of `filterCategoryId`'s page.
 * Null when no known filter applies (do not restrict by id).
 */
export async function productIdsForFilters(categoryIds: string[], filterCategoryId: string, selected: Selected): Promise<string[] | null> {
  const literals = filterLiterals(await categoryFilters(filterCategoryId), selected);
  return literals.length ? visibleIds(categoryIds, {}, literals) : null;
}
