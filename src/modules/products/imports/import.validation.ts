import { Op } from 'sequelize';
import { ProductVariant } from '@database/models/productVariant.model';
import { canonicalVariantOptions } from '@modules/categories/attributeKeys';
import { assertMrpCoversGstPrices } from '../productPricingState';
import { assertNameFreeForSeller } from '../productNames';
import { sequelize } from '@database/models';
import { productsService } from '../products.service';
import { AppError } from '@core/errors/AppError';
import type { ImportGroup } from './import.types';
export const importFailure = (error: unknown) => (error instanceof AppError ? error.message : 'Validation could not finish. Please retry.');
const attrKey = (attrs: Record<string, string>) =>
  Object.entries(attrs)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k.toLowerCase()}:${v.toLowerCase()}`)
    .join('|');
/** Reused by dry run and by the writer inside its transaction. */
export async function validateImportGroup(group: ImportGroup, vendorId: string) {
  if (!group.product) return;
  const issue = (field: string, message: string, index = 0) =>
    group.issues.push({
      line: group.lines[index] ?? group.lines[0]!,
      sku: group.variants[index]?.sku,
      field,
      value: group.variants[index]?.sku ?? '',
      message,
    });
  try {
    await sequelize.transaction((t) => assertNameFreeForSeller(vendorId, group.product!.name, null, t));
    const existing = await ProductVariant.findAll({
      where: { vendorId, sku: { [Op.in]: group.variants.map((v) => v.sku) } },
      attributes: ['sku'],
    });
    for (const row of existing)
      issue(
        'sku',
        `SKU ${row.sku} already exists in this store.`,
        group.variants.findIndex((v) => v.sku === row.sku),
      );
    const skus = new Set<string>(),
      options = new Set<string>();
    for (const [index, variant] of group.variants.entries()) {
      if (skus.has(variant.sku)) issue('sku', `Duplicate SKU ${variant.sku} in this product.`, index);
      skus.add(variant.sku);
      try {
        variant.attributes = await canonicalVariantOptions(group.product.categoryId, variant.attributes);
      } catch (error) {
        issue('options', importFailure(error), index);
      }
      const key = attrKey(variant.attributes);
      if (group.variants.length > 1 && (!key || options.has(key)))
        issue('options', 'Each variant must have a distinct, nonempty option combination.', index);
      options.add(key);
    }
    await assertMrpCoversGstPrices(
      group.product.categoryId,
      group.variants.map((v) => v.price),
      group.product.compareAtPrice ?? null,
    );
    group.displayPrices = await Promise.all(
      group.variants.map(async (variant) => (await productsService.gstPreview(group.product!.categoryId, variant.price)).displayPrice),
    );
  } catch (error) {
    issue('product', importFailure(error));
  }
}
