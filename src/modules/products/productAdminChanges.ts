import type { Transaction } from 'sequelize';
import type { ProductWriteAudit } from './productWriteAudit';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ProductImage } from '@database/models/productImage.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { productsService } from './products.service';
import { productsRepository } from './products.repository';
import { changedPricingFields, variantPriceChanged } from './productPricingRules';
import { actsInOwnStore, assertPricingChangeAllowed, isOnBehalf, type ProductActor } from './productChangePolicy';
import { auditOnBehalf, beforeAfter, changedFieldNames, notifyUpdated, type OnBehalfAction } from './productChangeAudit';
import { assertProductMediaOwnership } from './productMediaOwnership';
import { recordVendorLiveEdit } from './vendorLiveEdits';
import type { AddImageRequest, AddVariantRequest, UpdateProductRequest, UpdateVariantRequest } from './products.dto';

/**
 * Edits go through here so that one place decides who may change what and records platform edits:
 * pricing needs the vendor or `product.pricing` (with a written reason), and everything a platform admin
 * does to a vendor's product is audited "on behalf" and told to the vendor.
 */
const today = () => new Date().toISOString().slice(0, 10);

/** Who is changing a variant; a vendor changing their own listing's pricing is reviewed. */
const editor = (actor: ProductActor, product: { vendorId: string | null; status: string }, sendForReview?: boolean) => ({
  actorId: actor.id,
  ownStore: actsInOwnStore(actor, product) || (actor.canManage && Boolean(sendForReview) && Boolean(product.vendorId)),
});

async function loadProduct(productId: string, transaction?: Transaction) {
  const product = await productsRepository.findById(productId, { transaction });
  if (!product) throw new NotFoundError('Product');
  return product;
}

type Recorded = {
  action: OnBehalfAction;
  changedFields: string[];
  metadata?: Record<string, unknown>;
  /** A pricing change always notifies; content edits are bundled into one email a day. */
  reason?: string | null;
};

/** Writes the audit row and tells the vendor, only when a platform admin acted on a vendor's product. */
async function record(
  actor: ProductActor,
  product: { id: string; name: string; vendorId: string | null; status: string; listedByPlatform?: boolean | null },
  entry: Recorded,
  transaction?: Transaction,
) {
  if (!isOnBehalf(actor, product)) return;
  const audit = await auditOnBehalf(
    {
      actorId: actor.id,
      action: entry.action,
      productId: product.id,
      vendorId: product.vendorId!,
      name: product.name,
      metadata: { ...entry.metadata, changedFields: entry.changedFields, ...(entry.reason && { reason: entry.reason }) },
    },
    transaction,
  );
  const pricing = entry.action === 'PRODUCT_PRICING_CHANGED_ON_BEHALF' || Boolean(entry.reason);
  const notify = () => {
    void notifyUpdated(product.vendorId!, pricing ? audit.id : `${product.id}:${today()}`, {
      productName: product.name,
      changes: entry.changedFields.join(', ') || 'details',
      reason: entry.reason,
    });
  };
  if (transaction) transaction.afterCommit(notify);
  else notify();
}

export async function updateProductAs(actor: ProductActor, id: string, dto: UpdateProductRequest & { changeReason?: string }) {
  const { changeReason, sendForReview, ...changes } = dto;
  const audit: ProductWriteAudit = async (transaction, before) => {
    await assertProductMediaOwnership(
      [
        changes.videoUrl !== before.videoUrl ? changes.videoUrl : null,
        changes.sizeChartUrl !== before.sizeChartUrl ? changes.sizeChartUrl : null,
      ],
      actor,
    );
    const pricingFields = changedPricingFields(before, changes);
    const reason = pricingFields.length ? assertPricingChangeAllowed(actor, before, changeReason) : null;
    const snapshot = before.get({ plain: true }) as Record<string, unknown>;
    const changedFields = changedFieldNames(snapshot, changes as Record<string, unknown>);
    if (!changedFields.length) return;
    await recordVendorLiveEdit(actor, before.get({ plain: true }) as typeof before, changedFields, changes, transaction);
    await record(
      actor,
      before,
      {
        action: pricingFields.length ? 'PRODUCT_PRICING_CHANGED_ON_BEHALF' : 'PRODUCT_UPDATED_ON_BEHALF',
        changedFields,
        reason,
        metadata: pricingFields.length ? beforeAfter(snapshot, changes as Record<string, unknown>, pricingFields) : undefined,
      },
      transaction,
    );
  };
  return productsService.updateProduct(id, actor.vendorId, changes, { actorId: actor.id, audit, reviewPricing: actor.canManage && sendForReview });
}

export async function addVariantAs(actor: ProductActor, productId: string, dto: AddVariantRequest & { changeReason?: string }, transaction?: Transaction) {
  const { changeReason, sendForReview, ...variantFields } = dto;
  const product = await loadProduct(productId, transaction);
  return productsService.addVariant(productId, variantFields, editor(actor, product, sendForReview), async (transaction, before) => {
    const reason = assertPricingChangeAllowed(actor, before, changeReason);
    await record(
      actor,
      before,
      {
        action: 'PRODUCT_VARIANT_ADDED_ON_BEHALF',
        changedFields: ['variant'],
        reason,
        metadata: { sku: variantFields.sku, price: variantFields.price, stock: variantFields.stock ?? null },
      },
      transaction,
    );
  }, transaction);
}

export async function updateVariantAs(actor: ProductActor, variantId: string, dto: UpdateVariantRequest & { changeReason?: string }) {
  const { changeReason, sendForReview, ...changes } = dto;
  const row = await ProductVariant.findByPk(variantId);
  if (!row) throw new NotFoundError('ProductVariant');
  const product = await loadProduct(row.productId);
  return productsService.updateVariant(variantId, changes, editor(actor, product, sendForReview), async (transaction, before, variant) => {
    if (!variant) throw new NotFoundError('ProductVariant');
    const priceChanged = variantPriceChanged(variant.price, changes.price);
    const reason = priceChanged ? assertPricingChangeAllowed(actor, before, changeReason) : null;
    const snapshot = variant.get({ plain: true }) as Record<string, unknown>;
    const changedFields = changedFieldNames(snapshot, changes as Record<string, unknown>);
    if (changedFields.includes('attributes'))
      await recordVendorLiveEdit(actor, before.get({ plain: true }) as typeof before, ['variant options'], {}, transaction);
    if (changedFields.length)
      await record(
        actor,
        before,
        {
          action: 'PRODUCT_VARIANT_UPDATED_ON_BEHALF',
          changedFields: changedFields.map((field) => `variant ${field}`),
          reason,
          metadata: { sku: variant.sku, ...(priceChanged && beforeAfter(snapshot, changes as Record<string, unknown>, ['price'])) },
        },
        transaction,
      );
  });
}

/** Media edits share the mutation's lock and transaction with their provenance. */
export async function changeImageAs<T>(
  actor: ProductActor,
  productId: string,
  what: string,
  run: (audit: ProductWriteAudit) => Promise<T>,
  mediaUrl?: string,
) {
  await assertProductMediaOwnership([mediaUrl], actor);
  return run(async (transaction, product) => {
    await recordVendorLiveEdit(actor, product.get({ plain: true }) as typeof product, [what], {}, transaction);
    await record(actor, product, { action: 'PRODUCT_IMAGE_CHANGED_ON_BEHALF', changedFields: [what] }, transaction);
  });
}

export async function addImageAs(actor: ProductActor, productId: string, dto: AddImageRequest, transaction?: Transaction) {
  return changeImageAs(actor, productId, 'images', (audit) => productsService.addImage(productId, dto, audit, transaction), dto.url);
}

/** The product an image belongs to (for the image routes, which carry only the image id). */
export async function productIdOfImage(imageId: string): Promise<string> {
  const image = await ProductImage.findByPk(imageId, { attributes: ['id', 'productId'] });
  if (!image) throw new NotFoundError('ProductImage');
  return image.productId;
}

/** A platform edit of stock from the inventory screen. */
export async function recordStockEdit(actor: ProductActor, variantId: string, before: number, after: number, transaction: Transaction) {
  const variant = await ProductVariant.findByPk(variantId, { attributes: ['id', 'sku', 'productId'], transaction });
  if (!variant) return;
  const product = await loadProduct(variant.productId, transaction);
  if (before === after) return;
  await record(
    actor,
    product,
    {
      action: 'PRODUCT_STOCK_UPDATED_ON_BEHALF',
      changedFields: ['variant stock'],
      metadata: { sku: variant.sku, before: { stock: before }, after: { stock: after } },
    },
    transaction,
  );
}

export async function deleteVariantAs(actor: ProductActor, variantId: string) {
  await productsService.deleteVariant(variantId, async (transaction, product, variant) => {
    if (!variant) throw new NotFoundError('ProductVariant');
    await recordVendorLiveEdit(actor, product.get({ plain: true }) as typeof product, ['variant removed'], {}, transaction);
    await record(
      actor,
      product,
      {
        action: 'PRODUCT_VARIANT_DELETED_ON_BEHALF',
        changedFields: ['variant removed'],
        metadata: { sku: variant.sku, price: Number(variant.price), stock: Number(variant.stock) },
      },
      transaction,
    );
  });
}

export async function deleteProductAs(actor: ProductActor, id: string) {
  await productsService.deleteProduct(id, actor.vendorId, async (transaction, product) => {
    await record(actor, product, { action: 'PRODUCT_DELETED_ON_BEHALF', changedFields: ['listing deleted'] }, transaction);
  });
}
