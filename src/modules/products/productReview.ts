import { Op, type Transaction } from 'sequelize';
import { PRODUCT_STATUS } from '@core/constants/statuses';
import { AuditLog } from '@database/models/auditLog.model';
import type { Product } from '@database/models/product.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { notifyBackInStock, notifyPendingStockAlerts } from '@modules/inventory/backInStock';
import { logAudit } from '@modules/audit/audit.service';
import { notifyAdminsOfReviewRequest } from '@modules/notifications/events/listingEvents';

export const APPROVAL_ACTIONS = ['PRODUCT_APPROVED', 'PRODUCT_APPROVED_OWN_WORK', 'PRODUCT_AUTO_APPROVED'];
/** Pricing changes that sent a listing back, and those made while it was already off sale. */
export const CHANGE_ACTIONS = ['PRODUCT_SENT_BACK_FOR_REVIEW', 'PRODUCT_PRICING_CHANGED_IN_REVIEW'];

/** One thing a vendor changed about what a listing costs, or how it is taxed and paid for. */
export type PricingChange = { field: string; sku?: string; before: unknown; after: unknown };

const FIELD_LABELS: Record<string, string> = {
  basePrice: 'price',
  compareAtPrice: 'MRP',
  categoryId: 'category',
  hsnCode: 'HSN code',
  codEnabled: 'cash on delivery',
};

/** The vendor's own change, as the service writing it needs to know it. */
export type VendorEdit = { actorId: string };

/** A listing that has passed review: on sale, or paused by its vendor. */
export const isApprovedListing = (status: string): boolean => status === PRODUCT_STATUS.LIVE || status === PRODUCT_STATUS.PAUSED;

/** The changed pricing fields of a product, with the values they had and have. */
export function productPricingChanges(product: object, update: object, fields: string[]): PricingChange[] {
  const value = (row: object, field: string) => (row as Record<string, unknown>)[field] ?? null;
  return fields.map((field) => ({ field: FIELD_LABELS[field] ?? field, before: value(product, field), after: value(update, field) }));
}

/**
 * A vendor's change to the pricing of an approved listing takes it off sale until a reviewer
 * approves it again. Call inside the transaction that makes the change, so the new figure is
 * never on sale unreviewed; run the returned function once that transaction has committed.
 * A listing approved before and not on sale now (waiting, or rejected) keeps its status; the
 * change is only recorded, for the reviewer. Does nothing for a listing never approved.
 */
export async function sendBackForReview(
  product: Product,
  changes: PricingChange[],
  edit: VendorEdit,
  transaction: Transaction,
): Promise<() => void> {
  if (!changes.length) return () => undefined;
  if (!isApprovedListing(product.status)) {
    await recordChangeInReview(product, changes, edit, transaction);
    return () => undefined;
  }
  const submittedAt = new Date();
  await product.update(
    { status: PRODUCT_STATUS.PENDING_APPROVAL, submittedAt, reviewedAt: null, rejectionNote: null, updatedBy: edit.actorId },
    { transaction },
  );
  await logAudit({
    actorId: edit.actorId,
    action: 'PRODUCT_SENT_BACK_FOR_REVIEW',
    entityType: 'Product',
    entityId: product.id,
    metadata: { vendorId: product.vendorId, name: product.name, changes },
    transaction,
  });
  return () =>
    void notifyAdminsOfReviewRequest({
      productId: product.id,
      productName: product.name,
      vendorId: product.vendorId!,
      changes: [...new Set(changes.map((change) => change.field))].join(', '),
      submittedAt,
    });
}

/** For the reviewer of a listing that had been approved: what the vendor changed meanwhile. */
async function recordChangeInReview(product: Product, changes: PricingChange[], edit: VendorEdit, transaction: Transaction) {
  const reviewedBefore = await AuditLog.count({
    where: { entityType: 'Product', entityId: product.id, action: { [Op.in]: [...APPROVAL_ACTIONS, CHANGE_ACTIONS[0]!] } },
    transaction,
  });
  if (!reviewedBefore) return;
  await logAudit({
    actorId: edit.actorId,
    action: 'PRODUCT_PRICING_CHANGED_IN_REVIEW',
    entityType: 'Product',
    entityId: product.id,
    metadata: { vendorId: product.vendorId, name: product.name, changes },
    transaction,
  });
}

/**
 * Options a vendor added that have now been approved: whoever saved the product or asked for it
 * hears of those in stock. Call when approving, before the approval itself is logged.
 */
export async function prepareNewOptions(productId: string, transaction?: Transaction): Promise<() => Promise<void>> {
  const previous = await AuditLog.findOne({
    where: { entityType: 'Product', entityId: productId, action: { [Op.in]: APPROVAL_ACTIONS } },
    order: [['createdAt', 'DESC']],
    transaction,
  });
  if (!previous) return () => notifyPendingStockAlerts(productId);
  const rounds = await AuditLog.findAll({
    where: { entityType: 'Product', entityId: productId, action: { [Op.in]: CHANGE_ACTIONS }, createdAt: { [Op.gt]: previous.createdAt } },
    transaction,
  });
  const skus = rounds.flatMap((round) =>
    ((round.metadata as { changes?: PricingChange[] } | null)?.changes ?? []).flatMap((change) =>
      change.field === 'new variant' && change.sku ? [change.sku] : [],
    ),
  );
  if (!skus.length) return () => notifyPendingStockAlerts(productId);
  const added = await ProductVariant.findAll({
    where: { productId, sku: { [Op.in]: skus }, stock: { [Op.gt]: 0 } },
    attributes: ['id'],
    transaction,
  });
  return async () => {
    for (const variant of added) await notifyBackInStock(productId, variant.id);
    await notifyPendingStockAlerts(
      productId,
      added.map((variant) => variant.id),
    );
  };
}

export async function announceNewOptions(productId: string): Promise<void> {
  const notify = await prepareNewOptions(productId);
  await notify();
}
