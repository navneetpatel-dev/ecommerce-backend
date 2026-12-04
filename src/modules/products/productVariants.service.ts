import type { Transaction } from 'sequelize';
import { ProductImage } from '@database/models/productImage.model';
import type { ProductWriteAudit } from './productWriteAudit';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { sequelize } from '@database/models';
import { Product } from '@database/models/product.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { inventoryService } from '@modules/inventory/inventory.service';
import { lockedStockEdit } from '@modules/inventory/applyStockEdit';
import { productsRepository } from './products.repository';
import { assertMrpCoversGstPrices, syncProductBasePrice } from './productPricingState';
import { assertNotLastOfListing } from './listingRules';
import { variantPriceChanged } from './productPricingRules';
import { sendBackForReview, isApprovedListing } from './productReview';
import { auditStockEdit, recordStockMovement } from '@modules/inventory/stockLedger';
import { canonicalVariantOptions } from '@modules/categories/attributeKeys';
import type { AddVariantRequest, UpdateVariantRequest } from './products.dto';

/** Adding, changing and removing a product's variants (`productsService` exposes these). */

export type VariantEditor = { actorId: string; ownStore: boolean };

function canonicalAttributeKey(attrs: Record<string, string> | null | undefined): string {
  if (!attrs) return '';
  return Object.entries(attrs)
    .map(([k, v]) => `${k.trim().toLowerCase()}:${String(v).trim().toLowerCase()}`)
    .sort()
    .join('|');
}

async function assertUniqueVariantAttributes(
  productId: string,
  attrs: Record<string, string>,
  excludeVariantId: string | null,
  transaction: import('sequelize').Transaction,
) {
  const key = canonicalAttributeKey(attrs);
  if (!key) return;
  const siblings = await ProductVariant.findAll({
    where: { productId },
    attributes: ['id', 'attributes'],
    transaction,
  });
  const duplicate = siblings.find(
    (s) => s.id !== excludeVariantId && canonicalAttributeKey(s.attributes as Record<string, string>) === key,
  );
  if (duplicate) {
    throw new ValidationError('A variant with these options already exists on this product');
  }
}

/** `by` says who is changing it: the vendor's own change sends an approved listing back for review. */
export async function addVariant(productId: string, data: AddVariantRequest, by?: VariantEditor, audit?: ProductWriteAudit, transaction?: Transaction) {
  const edit = by?.ownStore ? { actorId: by.actorId } : undefined;
  const save = async (t: Transaction) => {
    const product = await productsRepository.findById(productId, { transaction: t, lock: t.LOCK?.UPDATE });
    if (!product) throw new NotFoundError('Product');

    await audit?.(t, product);
    // A SKU is the seller's own code: only theirs can clash.
    const existing = await ProductVariant.findOne({
      where: { sku: data.sku, vendorId: product.vendorId },
      include: [{ model: Product, as: 'product', attributes: ['id', 'deletedAt'], paranoid: false }],
      transaction: t,
    });
    if (existing) {
      // A deleted product's variants keep their SKUs (order history names them).
      const ofDeleted = (existing as ProductVariant & { product?: Product }).product?.deletedAt;
      throw new ValidationError(ofDeleted ? ERROR_MESSAGES.PRODUCT_SKU_ON_DELETED : ERROR_MESSAGES.PRODUCT_SKU_EXISTS);
    }

    // A piece may not sell above the product's MRP (which includes GST).
    await assertMrpCoversGstPrices(
      product.categoryId,
      [data.price],
      product.compareAtPrice == null ? null : Number(product.compareAtPrice),
      ERROR_MESSAGES.PRODUCT_VARIANT_ABOVE_MRP,
    );

    const canonicalAttrs = await canonicalVariantOptions(product.categoryId, data.attributes ?? {}, t);
    await assertUniqueVariantAttributes(productId, canonicalAttrs, null, t);

    const variant = await ProductVariant.create(
      {
        productId,
        vendorId: product.vendorId,
        ...data,
        attributes: canonicalAttrs,
      },
      { transaction: t },
    );
    await syncProductBasePrice(productId, t);
    await recordStockMovement(variant, 0, Number(variant.stock), { reason: 'NEW_OPTION', actorId: by?.actorId ?? null }, t);

    const afterCommit = edit
      ? await sendBackForReview(product, [{ field: 'new variant', sku: variant.sku, before: null, after: data.price }], edit, t)
      : null;
    t.afterCommit(() => {
      afterCommit?.();
      if (Number(variant.stock) > 0) void inventoryService.notifyBackInStock(productId, variant.id);
    });
    return variant;
  };
  return transaction ? save(transaction) : sequelize.transaction(save);
}

export async function updateVariant(variantId: string, data: UpdateVariantRequest, by?: VariantEditor, audit?: ProductWriteAudit) {
  const vendor = by?.ownStore ? { actorId: by.actorId } : undefined;
  let shouldNotifyRestock = false;
  let notifyProductId = '';
  let afterCommit: (() => void) | null = null;
  const variant = await sequelize.transaction(async (t) => {
    const reference = await ProductVariant.findByPk(variantId, { attributes: ['productId'], transaction: t });
    if (!reference) throw new NotFoundError('ProductVariant');
    const product = await productsRepository.findById(reference.productId, { transaction: t, lock: t.LOCK?.UPDATE });
    if (!product) throw new NotFoundError('Product');
    const { expectedStock, ...fields } = data;
    // A stock change is applied to the stock as it is now, under a row lock (taken before the read).
    const edit =
      fields.stock !== undefined && expectedStock !== undefined ? await lockedStockEdit(variantId, fields.stock, expectedStock, t) : null;
    if (edit) fields.stock = edit.next;
    const row = await ProductVariant.findByPk(variantId, { transaction: t });
    if (!row) throw new NotFoundError('ProductVariant');

    await audit?.(t, product, row);
    const previousStock = edit?.previous ?? Number(row.stock ?? 0);

    if (data.price !== undefined) {
      const product = await Product.findByPk(row.productId, {
        attributes: ['id', 'categoryId', 'compareAtPrice'],
        transaction: t,
      });
      await assertMrpCoversGstPrices(
        product?.categoryId ?? null,
        [data.price],
        product?.compareAtPrice == null ? null : Number(product.compareAtPrice),
        ERROR_MESSAGES.PRODUCT_VARIANT_ABOVE_MRP,
      );
    }

    if (fields.attributes) {
      const owner = await Product.findByPk(row.productId, { attributes: ['categoryId'], transaction: t });
      if (owner)
        fields.attributes = await canonicalVariantOptions(owner.categoryId, fields.attributes, t, row.attributes as Record<string, string>);
      await assertUniqueVariantAttributes(row.productId, fields.attributes as Record<string, string>, row.id, t);
    }
    const priceBefore = Number(row.price);
    await row.update(fields, { transaction: t });
    if (fields.stock !== undefined) {
      const actorId = by?.actorId ?? null;
      await recordStockMovement(row, previousStock, fields.stock, { reason: 'MANUAL_EDIT', actorId }, t);
      if (actorId) await auditStockEdit(actorId, row, previousStock, fields.stock, t);
    }
    if (data.price !== undefined) await syncProductBasePrice(row.productId, t);
    if (vendor && variantPriceChanged(priceBefore, data.price)) {
      const product = await Product.findByPk(row.productId, { transaction: t });
      const change = { field: 'variant price', sku: row.sku, before: priceBefore, after: data.price };
      if (product) afterCommit = await sendBackForReview(product, [change], vendor, t);
    }

    if (fields.stock !== undefined && previousStock <= 0 && fields.stock > 0) {
      shouldNotifyRestock = true;
      notifyProductId = row.productId;
    }

    return row;
  });
  (afterCommit as (() => void) | null)?.();

  if (shouldNotifyRestock && notifyProductId) {
    void inventoryService.notifyBackInStock(notifyProductId, variantId);
  }

  return variant;
}

export async function deleteVariant(variantId: string, audit?: ProductWriteAudit) {
  return sequelize.transaction(async (t) => {
    let variant = await ProductVariant.findByPk(variantId, { transaction: t });
    if (!variant) throw new NotFoundError('ProductVariant');

    const product = await productsRepository.findById(variant.productId, { transaction: t, lock: t.LOCK?.UPDATE });
    if (!product) throw new NotFoundError('Product');
    variant = await ProductVariant.findByPk(variantId, { transaction: t });
    if (!variant) throw new NotFoundError('ProductVariant');
    await audit?.(t, product, variant);
    await assertNotLastOfListing(variant.productId, 'variant', t);
    // Soft delete: order history still names the variant.
    await variant.destroy({ transaction: t });
    await ProductImage.destroy({ where: { productId: variant.productId, variantId }, transaction: t });
    const primary = await ProductImage.findOne({ where: { productId: variant.productId, isPrimary: true }, transaction: t });
    if (!primary) {
      const next = await ProductImage.findOne({
        where: { productId: variant.productId },
        order: [
          ['createdAt', 'ASC'],
          ['id', 'ASC'],
        ],
        transaction: t,
      });
      await next?.update({ isPrimary: true }, { transaction: t });
    }
    if (
      (isApprovedListing(product.status) || product.status === 'PENDING_APPROVAL') &&
      (await ProductImage.count({ where: { productId: product.id }, transaction: t })) === 0
    )
      throw new ValidationError('Add an image for the remaining options before removing this variant.');
    await syncProductBasePrice(variant.productId, t);
  });
}
