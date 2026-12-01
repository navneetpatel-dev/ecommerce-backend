import { CATEGORY_STATUS } from '@core/constants/statuses';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { Category } from '@database/models/category.model';
import { taxService } from '@modules/tax/tax.service';

type Gst = { gstPercentage: number; priceBandThreshold: number | null; gstPercentageAbove: number | null };

type PickerCategory = {
  id: string;
  name: string;
  parentId: string | null;
  imageUrl: string | null;
  displayOrder: number;
  status: string;
};

export type CategoryPickerItem = Gst & {
  id: string;
  name: string;
  /** Nesting level in the tree (0 = top level); 0 for search results, which are listed flat. */
  depth: number;
  imageUrl: string | null;
  parentId: string | null;
  childCount: number;
  ancestors: Array<{ id: string; name: string }>;
  /** "Home & Kitchen › Cookware": where a search result sits in the tree. */
  path: string | null;
};

const byOrderThenName = (a: PickerCategory, b: PickerCategory) =>
  a.displayOrder - b.displayOrder || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id);

/**
 * The categories a product can be filed under, as one ordered list: the tree walked depth first
 * (parents before their children, siblings by display order then name), active categories only.
 * A search returns the matching categories flat, each with its path. Pure: no database access.
 */
export function buildPickerList(
  all: PickerCategory[],
  rates: Map<string, Gst>,
  query: { search?: string; id?: string; parentId?: string },
): CategoryPickerItem[] {
  const byId = new Map(all.map((category) => [category.id, category]));
  const eligible = (category: PickerCategory) => {
    const seen = new Set<string>();
    let cursor: PickerCategory | undefined = category;
    while (cursor) {
      if (seen.has(cursor.id) || cursor.status !== CATEGORY_STATUS.ACTIVE) return false;
      seen.add(cursor.id);
      if (!cursor.parentId) return true;
      cursor = byId.get(cursor.parentId);
    }
    return false;
  };
  const active = all.filter(eligible);
  const activeIds = new Set(active.map((category) => category.id));
  const children = new Map<string | null, PickerCategory[]>();
  for (const category of active) {
    // Only reachable active branches are selectable, matching catalog publication.
    const key = category.parentId && activeIds.has(category.parentId) ? category.parentId : null;
    children.set(key, [...(children.get(key) ?? []), category]);
  }
  for (const list of children.values()) list.sort(byOrderThenName);

  const ancestorsOf = (category: PickerCategory, activeOnly = false): Array<{ id: string; name: string }> => {
    const ancestors: Array<{ id: string; name: string }> = [];
    const seen = new Set<string>([category.id]);
    let parent = category.parentId ? byId.get(category.parentId) : undefined;
    while (parent && !seen.has(parent.id)) {
      if (activeOnly && !activeIds.has(parent.id)) break;
      seen.add(parent.id);
      ancestors.unshift({ id: parent.id, name: parent.name });
      parent = parent.parentId ? byId.get(parent.parentId) : undefined;
    }
    return ancestors;
  };
  const pathOf = (category: PickerCategory): string | null =>
    ancestorsOf(category)
      .map((node) => node.name)
      .join(' › ') || null;
  const toItem = (category: PickerCategory, depth: number, path: string | null): CategoryPickerItem => ({
    id: category.id,
    name: category.name,
    depth,
    imageUrl: category.imageUrl,
    parentId: category.parentId && activeIds.has(category.parentId) ? category.parentId : null,
    childCount: children.get(category.id)?.length ?? 0,
    ancestors: ancestorsOf(category, true),
    path,
    ...(rates.get(category.id) ?? { gstPercentage: 18, priceBandThreshold: null, gstPercentageAbove: null }),
  });

  const ordered: Array<{ category: PickerCategory; depth: number }> = [];
  const visited = new Set<string>();
  const walk = (parentId: string | null, depth: number) => {
    for (const category of children.get(parentId) ?? []) {
      if (visited.has(category.id)) continue;
      visited.add(category.id);
      ordered.push({ category, depth });
      walk(category.id, depth + 1);
    }
  };
  walk(null, 0);

  if (query.id) {
    const found = ordered.find((row) => row.category.id === query.id);
    return found ? [toItem(found.category, found.depth, pathOf(found.category))] : [];
  }
  if (query.parentId !== undefined) {
    const parent = query.parentId === 'root' ? null : query.parentId;
    const siblings = ordered.filter(
      ({ category }) => (category.parentId && activeIds.has(category.parentId) ? category.parentId : null) === parent,
    );
    const term = query.search?.trim().toLowerCase();
    return siblings
      .filter(({ category }) => !term || category.name.toLowerCase().includes(term))
      .map(({ category, depth }) => toItem(category, depth, pathOf(category)));
  }
  const term = query.search?.trim().toLowerCase();
  if (term) {
    return ordered
      .filter((row) => row.category.name.toLowerCase().includes(term))
      .map((row) => toItem(row.category, 0, pathOf(row.category)));
  }
  return ordered.map((row) => toItem(row.category, row.depth, null));
}

/** One page of the picker list. Three small queries; the ordering and paging are done in memory. */
export async function listCategoriesForPicker(query: { page: number; limit: number; search?: string; id?: string; parentId?: string }) {
  const all = (await Category.findAll({
    attributes: ['id', 'name', 'parentId', 'imageUrl', 'displayOrder', 'status'],
    raw: true,
  })) as unknown as PickerCategory[];
  const rates = new Map(
    (await taxService.categoryGstRates(all)).map((rate) => [
      rate.categoryId,
      { gstPercentage: rate.gstPercentage, priceBandThreshold: rate.priceBandThreshold, gstPercentageAbove: rate.gstPercentageAbove },
    ]),
  );
  const list = buildPickerList(all, rates, query);
  const offset = paginationOffset(query.page, query.limit);
  return {
    categories: list.slice(offset, offset + query.limit),
    pagination: buildPaginationMeta(list.length, query.page, query.limit),
  };
}
