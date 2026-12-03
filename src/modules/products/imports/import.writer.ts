import type { Transaction } from 'sequelize';
import { Product, ProductVariant, ProductImage, ProductCategory, Vendor } from '@database/models';
import { PRODUCT_STATUS } from '@core/constants/statuses';
import { ValidationError } from '@core/errors/ValidationError';
import { categoriesService } from '@modules/categories/categories.service';
import { canonicalVariantOptions } from '@modules/categories/attributeKeys';
import { recordStockMovement } from '@modules/inventory/stockLedger';
import { assertNameFreeForSeller, productSlugFor } from '../productNames';
import { syncProductBasePrice, assertMrpCoversGstPrices } from '../productPricingState';
import { auditOnBehalf } from '../productChangeAudit';
import { CreateProductSchema, AddVariantSchema } from '../products.dto';
import { assertProductMediaUrl } from '../productMediaRules';
import { validateImportAssets } from './import.images';
import { assertImportAuthority } from './import.authority';
import type { ImportSession, ImportGroup } from './import.types';
/** Parent, every option, media and stock/audit entries share the group transaction. */
export async function writeImportGroup(session: ImportSession, group: ImportGroup, t: Transaction): Promise<string> {
  await assertImportAuthority(session);
  const authoredBy = session.data.committedByManagerId ?? session.actorId;
  // Serialize name allocation within a vendor, including two import sessions.
  await Vendor.findByPk(session.vendorId, { transaction: t, lock: t.LOCK.UPDATE });
  const data = CreateProductSchema.parse(group.product);
  await assertNameFreeForSeller(session.vendorId, data.name, null, t);
  await categoriesService.assertActiveCategory(data.categoryId, t);
  await assertMrpCoversGstPrices(
    data.categoryId,
    group.variants.map((v) => v.price),
    data.compareAtPrice ?? null,
  );
  await validateImportAssets(
    session.id,
    { ...session.data, assets: session.data.assets.filter((asset) => group.images.some((image) => image.url === asset.url)) },
    {
      id: authoredBy,
      vendorId: session.vendorId,
      canManage: session.data.onBehalf || Boolean(session.data.committedByManagerId),
    },
  );
  const { secondaryCategoryIds, ...fields } = data;
  for (const id of secondaryCategoryIds) await categoriesService.assertActiveCategory(id, t);
  const base =
    data.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'product';
  const slug = await productSlugFor(base, null, t);
  const product = await Product.create(
    {
      ...fields,
      slug,
      vendorId: session.vendorId,
      status: PRODUCT_STATUS.DRAFT,
      createdBy: authoredBy,
      updatedBy: authoredBy,
      listedByPlatform: session.data.onBehalf,
    },
    { transaction: t },
  );
  await ProductCategory.bulkCreate(
    [...new Set(secondaryCategoryIds)].filter((id) => id !== data.categoryId).map((categoryId) => ({ productId: product.id, categoryId })),
    { transaction: t },
  );
  const variants = new Map<string, string>();
  const combinations = new Set<string>();
  for (const input of group.variants) {
    const variant = AddVariantSchema.parse(input);
    const attributes = await canonicalVariantOptions(data.categoryId, variant.attributes, t);
    const key = Object.entries(attributes)
      .map(([k, v]) => `${k.toLowerCase()}:${v.toLowerCase()}`)
      .sort()
      .join('|');
    if (group.variants.length > 1 && (!key || combinations.has(key)))
      throw new ValidationError('Each option combination must be distinct.');
    combinations.add(key);
    const row = await ProductVariant.create(
      { ...variant, attributes, productId: product.id, vendorId: session.vendorId, createdBy: authoredBy },
      { transaction: t },
    );
    variants.set(row.sku, row.id);
    await recordStockMovement(row, 0, row.stock, { reason: 'NEW_OPTION', actorId: authoredBy }, t);
  }
  const imageCreatedAt = Date.now();
  for (const [index, image] of group.images.entries()) {
    assertProductMediaUrl(image.url, 'images', 'images');
    if (image.sku && !variants.has(image.sku)) throw new ValidationError('Image refers to a missing option.');
    await ProductImage.create(
      {
        productId: product.id,
        variantId: image.sku ? variants.get(image.sku)! : null,
        url: image.url,
        isPrimary: index === 0,
        createdAt: new Date(imageCreatedAt + index),
        createdBy: authoredBy,
      },
      { transaction: t },
    );
  }
  await syncProductBasePrice(product.id, t);
  if (session.data.onBehalf || session.data.committedByManagerId)
    await auditOnBehalf(
      {
        actorId: authoredBy,
        action: 'PRODUCT_CREATED_ON_BEHALF',
        productId: product.id,
        vendorId: session.vendorId,
        name: product.name,
        metadata: { importId: session.id, productKey: group.key, importOwnerId: session.actorId },
      },
      t,
    );
  return product.id;
}
