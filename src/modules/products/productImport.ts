import { AppError } from '@core/errors/AppError';
import { ValidationError } from '@core/errors/ValidationError';
import { ProductVariant } from '@database/models/productVariant.model';
import { Category } from '@database/models/category.model';
import { categoriesService } from '@modules/categories/categories.service';
import { AddImageSchema, AddVariantSchema, CreateProductSchema, type BulkImportRowResult } from './products.dto';
import { assertProductMediaOwnership } from './productMediaOwnership';
import type { productsService } from './products.service';

type Service = Pick<typeof productsService, 'createProduct' | 'addVariant' | 'addImage' | 'deleteProduct'>;
type Row = Record<string, unknown>;
type Parsed<T> = { success: true; data: T } | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } };

function valid<T>(result: Parsed<T>): T {
  if (result.success) return result.data;
  throw new ValidationError(result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
}

/** The category at an address like `home/cookware`, or by its own address alone. */
async function categoryIdAt(address: string): Promise<string> {
  const slugs = address
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean);
  const refuse = () => new ValidationError(`There is no category at "${address}"`);
  const last = await Category.findOne({ where: { slug: slugs[slugs.length - 1] ?? '' }, attributes: ['id'] });
  if (!last) throw refuse();
  if (slugs.length > 1 && (await categoriesService.browsePath(last.id)) !== slugs.join('/')) throw refuse();
  return last.id;
}

/**
 * Creates one row's draft with its option and pictures. A row that cannot be finished leaves
 * nothing behind, so the seller can fix the file and send it again.
 */
async function importRow(service: Service, vendorId: string, actorId: string, row: Row, onBehalf: boolean): Promise<string> {
  const { category, secondaryCategories, sku, stock, variantOptions, weightGrams, lowStockAt, imageUrls, ...fields } = row;
  const secondary = (secondaryCategories as string[] | undefined) ?? [];
  const product = valid(
    CreateProductSchema.safeParse({
      ...fields,
      ...(category ? { categoryId: await categoryIdAt(String(category)) } : {}),
      secondaryCategoryIds: await Promise.all(secondary.map(categoryIdAt)),
    }),
  );
  const variant =
    sku == null
      ? null
      : valid(AddVariantSchema.safeParse({ sku, price: product.basePrice, stock, attributes: variantOptions, weightGrams, lowStockAt }));
  if (!variant && (stock != null || variantOptions != null)) throw new ValidationError('Give the option a sku as well');
  const images = ((imageUrls as string[] | undefined) ?? []).map((url, index) =>
    valid(AddImageSchema.safeParse({ url, isPrimary: index === 0 })),
  );

  await assertProductMediaOwnership(
    images.map((image) => image.url),
    { id: actorId, vendorId, canManage: onBehalf },
  );
  const created = await service.createProduct(vendorId, product, onBehalf ? { actorId, listedByPlatform: true } : { actorId });
  try {
    if (variant) await service.addVariant(created.id, variant, { actorId, ownStore: true });
    for (const image of images) await service.addImage(created.id, image);
  } catch (error) {
    await service.deleteProduct(created.id, vendorId);
    await ProductVariant.destroy({ where: { productId: created.id } });
    throw error;
  }
  return created.id;
}

/** Each row is imported on its own, so one bad row does not stop the others. */
export async function importProducts(service: Service, vendorId: string, actorId: string, rows: Row[], onBehalf = false): Promise<BulkImportRowResult[]> {
  const results: BulkImportRowResult[] = [];
  for (const [index, row] of rows.entries()) {
    const rowNumber = Number(row.sourceLine ?? index + 2); // +1 for 0-index, +1 for the header row
    try {
      results.push({ row: rowNumber, success: true, productId: await importRow(service, vendorId, actorId, row, onBehalf) });
    } catch (error) {
      results.push({ row: rowNumber, success: false, error: error instanceof AppError ? error.message : 'Failed to create product' });
    }
  }
  return results;
}
