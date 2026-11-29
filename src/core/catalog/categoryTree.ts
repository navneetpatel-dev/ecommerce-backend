import { Op, Sequelize, type Transaction } from 'sequelize';
import { Category } from '@database/models/category.model';

/**
 * The category tree, for rules written against a department that must cover everything
 * shelved under it (coupons, cashback offers). Deleted categories keep their place, so a
 * product still pointing at one stays inside its old department.
 */
export type CategoryTree = {
  /** Each id with every category below it. */
  selfAndDescendants: (ids: readonly string[]) => Set<string>;
  /** The category followed by its parents, nearest first. */
  selfAndAncestors: (id: string) => string[];
};

export async function loadCategoryTree(transaction?: Transaction): Promise<CategoryTree> {
  const all = await Category.findAll({ attributes: ['id', 'parentId'], transaction, paranoid: false });
  const parents = new Map(all.map((row) => [row.id, row.parentId ?? null]));
  const children = new Map<string, string[]>();
  for (const [id, parentId] of parents) {
    if (parentId) children.set(parentId, [...(children.get(parentId) ?? []), id]);
  }
  return {
    selfAndDescendants(ids) {
      const found = new Set<string>();
      const queue = [...ids];
      while (queue.length) {
        const id = queue.shift()!;
        if (found.has(id)) continue;
        found.add(id);
        queue.push(...(children.get(id) ?? []));
      }
      return found;
    },
    selfAndAncestors(id) {
      const lineage: string[] = [];
      for (let next: string | null = id; next && !lineage.includes(next); next = parents.get(next) ?? null) lineage.push(next);
      return lineage;
    },
  };
}

/**
 * SQL for the ids of a category and everything below it, for filters inside a query.
 * `root` is a bound parameter or an escaped value.
 */
export const categorySubtreeSql = (root: string): string =>
  `(WITH RECURSIVE subtree AS (
      SELECT id FROM categories WHERE id = ${root}
      UNION ALL SELECT child.id FROM categories child INNER JOIN subtree ON child."parentId" = subtree.id
    ) SELECT id FROM subtree)`;

/** The same, as a Sequelize condition on a category id column. */
export const inCategoryTree = (categoryId: string): { [operator: symbol]: ReturnType<typeof Sequelize.literal> } => {
  const sequelize = Category.sequelize!;
  return { [Op.in]: Sequelize.literal(categorySubtreeSql(sequelize.escape(categoryId))) };
};

/** Each category id mapped to itself plus every category below it. */
export async function expandCategories(ids: readonly string[], transaction?: Transaction): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  return (await loadCategoryTree(transaction)).selfAndDescendants(ids);
}
