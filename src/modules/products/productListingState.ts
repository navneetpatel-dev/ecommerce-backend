import { notifyPendingStockAlerts } from '@modules/inventory/backInStock';
import type { Transaction } from 'sequelize';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { PRODUCT_STATUS } from '@core/constants/statuses';
import { sequelize } from '@database/models';
import { ProductCategory } from '@database/models/productCategory.model';
import { logAudit } from '@modules/audit/audit.service';
import { categoriesService } from '@modules/categories/categories.service';
import { notifyVendorOfArchive } from '@modules/notifications/events/listingEvents';
import { vendorsService } from '@modules/vendors/vendors.service';
import { productsRepository } from './products.repository';

/** Pausing preserves the listing lifecycle. Archiving is a platform enforcement action. */

async function load(id: string, transaction: Transaction) {
  const product = await productsRepository.findById(id, { transaction, lock: transaction.LOCK?.UPDATE });
  if (!product) throw new NotFoundError('Product');
  return product;
}

/** Nothing is approved, submitted or resumed into a category shoppers cannot open. */
export async function assertCategoryOpen(categoryId: string, transaction?: Transaction): Promise<void> {
  if ((await categoriesService.browsePath(categoryId, transaction)) === null) {
    throw new ValidationError(ERROR_MESSAGES.PRODUCT_CATEGORY_CLOSED);
  }
}

async function manageableListing(id: string, vendorId: string | null, transaction: Transaction, isAdmin: boolean) {
  const product = await load(id, transaction);
  if (!isAdmin && (!vendorId || product.vendorId !== vendorId)) throw new ForbiddenError(ERROR_MESSAGES.NOT_YOUR_PRODUCT);
  return product;
}

export async function pauseProduct(id: string, vendorId: string | null, actorId: string, isAdmin = false): Promise<void> {
  await sequelize.transaction(async (t) => {
    const product = await manageableListing(id, vendorId, t, isAdmin);
    if (product.status !== PRODUCT_STATUS.LIVE) throw new ValidationError(ERROR_MESSAGES.PRODUCT_NOT_ON_SALE);
    await productsRepository.update(id, { status: PRODUCT_STATUS.PAUSED, pausedAt: new Date(), updatedBy: actorId }, { transaction: t });
    await logAudit({
      actorId,
      action: 'PRODUCT_PAUSED',
      entityType: 'Product',
      entityId: id,
      metadata: { vendorId: product.vendorId, name: product.name },
      transaction: t,
    });
  });
}

export async function resumeProduct(id: string, vendorId: string | null, actorId: string, isAdmin = false): Promise<void> {
  await sequelize.transaction(async (t) => {
    const product = await manageableListing(id, vendorId, t, isAdmin);
    if (product.status !== PRODUCT_STATUS.PAUSED) throw new ValidationError(ERROR_MESSAGES.PRODUCT_NOT_PAUSED);
    await assertCategoryOpen(product.categoryId, t);
    const secondary = await ProductCategory.findAll({ where: { productId: id }, attributes: ['categoryId'], transaction: t });
    if (product.vendorId) {
      await vendorsService.assertNotSuspended(product.vendorId);
      await vendorsService.assertCategoriesKycSatisfied(product.vendorId, [product.categoryId, ...secondary.map((link) => link.categoryId)]);
    }
    await productsRepository.update(id, { status: PRODUCT_STATUS.LIVE, pausedAt: null, updatedBy: actorId }, { transaction: t });
    await logAudit({
      actorId,
      action: 'PRODUCT_RESUMED',
      entityType: 'Product',
      entityId: id,
      metadata: { vendorId: product.vendorId, name: product.name },
      transaction: t,
    });
  });
  void notifyPendingStockAlerts(id);
}

/** The platform takes a listing off sale, saying why; only the platform can bring it back. */
export async function archiveProduct(id: string, actorId: string, reason: string): Promise<void> {
  const notify = await sequelize.transaction(async (t) => {
    const product = await load(id, t);
    await productsRepository.update(id, { status: PRODUCT_STATUS.ARCHIVED, pausedAt: null, archiveReason: reason }, { transaction: t });
    const audit = await logAudit({
      actorId,
      action: 'PRODUCT_ARCHIVED',
      entityType: 'Product',
      entityId: id,
      metadata: { name: product.name, reason, vendorId: product.vendorId },
      transaction: t,
    });
    const { vendorId, name } = product;
    return vendorId ? () => void notifyVendorOfArchive({ auditId: audit.id, vendorId, productName: name, reason }) : null;
  });
  notify?.();
}

export async function unarchiveProduct(id: string, actorId?: string): Promise<void> {
  await sequelize.transaction(async (t) => {
    const product = await load(id, t);
    if (product.status !== PRODUCT_STATUS.ARCHIVED) throw new ValidationError('Only archived products can be unarchived');
    await productsRepository.update(id, { status: PRODUCT_STATUS.DRAFT, pausedAt: null, archiveReason: null }, { transaction: t });
    if (actorId) {
      await logAudit({
        actorId,
        action: 'PRODUCT_UNARCHIVED',
        entityType: 'Product',
        entityId: id,
        metadata: { name: product.name, restoredStatus: PRODUCT_STATUS.DRAFT },
        transaction: t,
      });
    }
  });
}
