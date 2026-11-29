import { Op } from 'sequelize';
import { logger } from '@core/logger';
import { PRODUCT_STATUS } from '@core/constants/statuses';
import { Product } from '@database/models/product.model';
import { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { notificationsService } from '../notifications.service';
import { productReviewerIds } from './catalogEvents';

/** How many listings an email names before it only counts the rest. */
const NAMED_LISTINGS = 10;

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const vendorUserIds = async (vendorId: string) =>
  (await User.findAll({ where: { vendorId }, attributes: ['id'] })).map((user) => user.id);

/** A vendor's pricing change is waiting for approval: each reviewer hears of every such round. Never throws. */
export async function notifyAdminsOfReviewRequest(request: {
  productId: string;
  productName: string;
  vendorId: string;
  changes: string;
  submittedAt: Date;
}): Promise<void> {
  try {
    const vendor = await Vendor.findByPk(request.vendorId, { attributes: ['businessName'] });
    for (const userId of await productReviewerIds()) {
      await notificationsService.enqueue({
        userId,
        type: 'ADMIN_PRODUCT_REVIEW_REQUESTED',
        referenceType: 'Product',
        referenceId: `${request.productId}:${request.submittedAt.getTime()}`,
        templateData: {
          productName: request.productName,
          vendorName: vendor?.businessName ?? 'A vendor',
          changes: request.changes,
        },
      });
    }
  } catch (error) {
    logger.error('Telling admins about a listing waiting for review failed', { productId: request.productId, reason: reasonOf(error) });
  }
}

/** The platform archived a vendor's listing: the vendor is told why. Never throws. */
export async function notifyVendorOfArchive(archive: {
  auditId: string;
  vendorId: string;
  productName: string;
  reason: string;
}): Promise<void> {
  try {
    for (const userId of await vendorUserIds(archive.vendorId)) {
      await notificationsService.enqueue({
        userId,
        type: 'PRODUCT_ARCHIVED_BY_PLATFORM',
        referenceType: 'Product',
        referenceId: `${archive.auditId}:${userId}`,
        templateData: { productName: archive.productName, reason: archive.reason },
      });
    }
  } catch (error) {
    logger.error('Telling a vendor about an archived listing failed', { vendorId: archive.vendorId, reason: reasonOf(error) });
  }
}

/**
 * Categories were archived: each vendor with listings in them (on sale, paused or waiting for
 * approval) gets one email naming them. Never throws.
 */
export async function notifyVendorsOfArchivedCategory(category: { id: string; name: string }, archivedIds: string[]): Promise<void> {
  try {
    const listings = await Product.findAll({
      where: {
        categoryId: { [Op.in]: archivedIds },
        status: { [Op.in]: [PRODUCT_STATUS.LIVE, PRODUCT_STATUS.PAUSED, PRODUCT_STATUS.PENDING_APPROVAL] },
        vendorId: { [Op.ne]: null },
      },
      attributes: ['vendorId', 'name'],
      order: [['name', 'ASC']],
    });
    const byVendor = new Map<string, string[]>();
    for (const listing of listings) byVendor.set(listing.vendorId!, [...(byVendor.get(listing.vendorId!) ?? []), listing.name]);
    const archivedAt = Date.now();
    for (const [vendorId, names] of byVendor) {
      const rest = names.length - NAMED_LISTINGS;
      for (const userId of await vendorUserIds(vendorId)) {
        await notificationsService.enqueue({
          userId,
          type: 'PRODUCT_CATEGORY_ARCHIVED',
          referenceType: 'Category',
          referenceId: `${category.id}:${archivedAt}:${userId}`,
          templateData: {
            categoryName: category.name,
            count: names.length,
            productNames: names.slice(0, NAMED_LISTINGS).join(', ') + (rest > 0 ? ` and ${rest} more` : ''),
          },
        });
      }
    }
  } catch (error) {
    logger.error('Telling vendors about an archived category failed', { categoryId: category.id, reason: reasonOf(error) });
  }
}
