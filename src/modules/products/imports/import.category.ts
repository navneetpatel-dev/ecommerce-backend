import { Category } from '@database/models/category.model';
import { categoriesService } from '@modules/categories/categories.service';
import { ValidationError } from '@core/errors/ValidationError';
export async function importCategory(address: string): Promise<string> {
  const path = address
    .split('/')
    .map((p) => p.trim())
    .filter(Boolean);
  const last = path.at(-1) ?? '';
  const category = /^[0-9a-f-]{36}$/i.test(address) ? await Category.findByPk(address) : await Category.findOne({ where: { slug: last } });
  if (!category || (path.length > 1 && (await categoriesService.browsePath(category.id)) !== path.join('/')))
    throw new ValidationError(`Unknown category path: ${address}`);
  await categoriesService.assertActiveCategory(category.id);
  return category.id;
}
