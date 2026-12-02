import { assertPublishablePrices } from './productMoney';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { AppError } from '@core/errors/AppError';
import { PRODUCT_STATUS } from '@core/constants/statuses';
import { ERROR_CODES, ERROR_MESSAGES } from '@core/constants/errors';
import { ProductVariant } from '@database/models/productVariant.model';
import { ProductImage } from '@database/models/productImage.model';
import { ProductCategory } from '@database/models/productCategory.model';
import { User } from '@database/models/user.model';
import { sequelize } from '@database/models';
import { vendorsService } from '@modules/vendors/vendors.service';
import { notificationsService } from '@modules/notifications/notifications.service';
import { logAudit } from '@modules/audit/audit.service';
import { productsRepository } from './products.repository';
import { assertApproverIndependent } from './productApprovalRules';
import { assertCategoryOpen } from './productListingState';
import { prepareNewOptions } from './productReview';
import { assertReviewedRevision } from './productRevision';
import type { RejectProductRequest } from './products.dto';
import type { ProductsService } from './products.service';
type ProductReader = Pick<ProductsService, 'getProductById'>;

export async function approveProduct(
  service: ProductReader,
  id: string,
  adminId: string,
  approverVendorId?: string | null,
  ownWorkReason?: string,
  expectedRevision?: string,
) {
  let ownWork = false as boolean;
  await sequelize.transaction(async (t) => {
    const row = await productsRepository.findById(id, { transaction: t, lock: t.LOCK?.UPDATE });
    if (!row) throw new NotFoundError('Product');

    if (approverVendorId && row.vendorId === approverVendorId) {
      throw new ForbiddenError(ERROR_MESSAGES.PRODUCT_SELF_APPROVAL);
    }
    ownWork = await assertApproverIndependent(row, adminId, ownWorkReason, t);

    if (row.status !== PRODUCT_STATUS.PENDING_APPROVAL) {
      throw new ValidationError(ERROR_MESSAGES.PRODUCT_NOT_PENDING_APPROVAL);
    }

    await assertReviewedRevision(row, expectedRevision, t);
    const variantCount = await ProductVariant.count({ where: { productId: id }, transaction: t });
    if (variantCount === 0) {
      throw new ValidationError('Cannot approve product without at least one variant.');
    }

    await assertPublishablePrices(row, t);
    const imageCount = await ProductImage.count({ where: { productId: id }, transaction: t });
    if (imageCount === 0) {
      throw new ValidationError('Cannot approve product without at least one image.');
    }

    const secondary = await ProductCategory.findAll({
      where: { productId: id },
      attributes: ['categoryId'],
      transaction: t,
    });
    const categoryIds = [row.categoryId, ...secondary.map((link) => link.categoryId)].filter(Boolean);
    if (!row.vendorId) {
      throw new AppError(ERROR_MESSAGES.VENDOR_KYC_BLOCKS_PRODUCT, 422, ERROR_CODES.VENDOR_KYC_BLOCKS_PRODUCT);
    }
    await vendorsService.assertNotSuspended(row.vendorId);
    await vendorsService.assertCategoriesKycSatisfied(row.vendorId, categoryIds);
    await assertCategoryOpen(row.categoryId, t);

    // A listing its vendor had paused stays paused: they resume it.
    await productsRepository.update(
      id,
      {
        status: row.pausedAt ? PRODUCT_STATUS.PAUSED : PRODUCT_STATUS.LIVE,
        approvedById: adminId,
        rejectionNote: null,
        reviewedAt: new Date(),
      },
      { transaction: t },
    );
    const notifyOptions = await prepareNewOptions(id, t);
    await logAudit({
      actorId: adminId,
      action: ownWork ? 'PRODUCT_APPROVED_OWN_WORK' : 'PRODUCT_APPROVED',
      entityType: 'Product',
      entityId: id,
      metadata: { name: row.name, ...(ownWork ? { reason: ownWorkReason } : {}) },
      transaction: t,
    });
    t.afterCommit(() => {
      void notifyOptions();
    });
  });

  const product = await service.getProductById(id);

  if (product.vendorId) {
    void User.findAll({ where: { vendorId: product.vendorId }, attributes: ['id'] })
      .then((vUsers) => {
        for (const u of vUsers) {
          void notificationsService
            .sendProductApproved(u.id, product, {
              productName: product.name,
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
  }
  return product;
}

export async function rejectProduct(
  service: ProductReader,
  id: string,
  data: Pick<RejectProductRequest, 'rejectionNote'>,
  actorId?: string,
  expectedRevision?: string,
) {
  await sequelize.transaction(async (t) => {
    const row = await productsRepository.findById(id, { transaction: t, lock: t.LOCK?.UPDATE });
    if (!row) throw new NotFoundError('Product');

    if (row.status !== PRODUCT_STATUS.PENDING_APPROVAL) {
      throw new ValidationError(ERROR_MESSAGES.PRODUCT_NOT_PENDING_APPROVAL);
    }

    await assertReviewedRevision(row, expectedRevision, t);
    await productsRepository.update(
      id,
      {
        status: PRODUCT_STATUS.REJECTED,
        rejectionNote: data.rejectionNote,
        reviewedAt: new Date(),
      },
      { transaction: t },
    );
    if (actorId)
      await logAudit({
        actorId,
        action: 'PRODUCT_REJECTED',
        entityType: 'Product',
        entityId: id,
        metadata: { name: row.name, rejectionNote: data.rejectionNote },
        transaction: t,
      });
  });

  const product = await service.getProductById(id);

  if (product.vendorId) {
    void User.findAll({ where: { vendorId: product.vendorId }, attributes: ['id'] })
      .then((vUsers) => {
        for (const u of vUsers) {
          void notificationsService
            .sendProductRejected(u.id, product, {
              productName: product.name,
              reason: data.rejectionNote,
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
  }
  return product;
}
