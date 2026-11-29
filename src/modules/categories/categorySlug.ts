import { Op, type Transaction } from 'sequelize';
import { Category } from '@database/models/category.model';
import { uniqueSlug } from '@utils/uniqueSlug';

/**
 * A category's address. Addresses are unique across the tree although names only need to be
 * among siblings, so a taken one takes its parent's name in front ("women-accessories").
 */
export async function categorySlugFor(
  base: string,
  parentId: string | null,
  excludeId: string | null,
  transaction: Transaction,
): Promise<string> {
  const isTaken = async (slug: string) =>
    (await Category.count({ where: { slug, ...(excludeId ? { id: { [Op.ne]: excludeId } } : {}) }, paranoid: false, transaction })) > 0;
  if (!(await isTaken(base))) return base;
  const parent = parentId ? await Category.findByPk(parentId, { attributes: ['slug'], transaction }) : null;
  return uniqueSlug(parent ? `${parent.slug}-${base}` : base, isTaken);
}
