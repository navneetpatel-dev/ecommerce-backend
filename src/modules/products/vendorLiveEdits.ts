import type { Transaction } from 'sequelize';
import { logAudit } from '@modules/audit/audit.service';
import { notifyAdminsOfVendorEdit } from '@modules/notifications/events/catalogEvents';
import { actsInOwnStore, type ProductActor, type ProductFacts } from './productChangePolicy';
import { isApprovedListing } from './productReview';

/** What shoppers read and see; a change to a listing that is on sale is published without review. */
const SHOWN_TO_SHOPPERS = [
  'name',
  'description',
  'images',
  'primary image',
  'variant options',
  'variant removed',
  'brand',
  'specs',
  'highlights',
  'tags',
  'warrantyMonths',
  'warrantyType',
  'deliveryNote',
  'returnNote',
  'videoUrl',
  'sizeChartUrl',
  'secondaryCategoryIds',
  'seoTitle',
  'seoDescription',
];

type Edited = ProductFacts & { id: string; name: string; description?: string | null };

/**
 * A vendor's content edit of an approved listing goes out without a review (pricing changes are
 * reviewed, see `productReview`), so it is recorded (with the old and new text)
 * and the people who approve products are told after commit. Its audit is part of the edit.
 */
export async function recordVendorLiveEdit(
  actor: ProductActor,
  product: Edited,
  changedFields: string[],
  update: Record<string, unknown> = {},
  transaction?: Transaction,
): Promise<void> {
  if (!actsInOwnStore(actor, product) || !isApprovedListing(product.status)) return;
  const shown = changedFields.filter((field) => SHOWN_TO_SHOPPERS.includes(field));
  if (!shown.length) return;
  const text = shown.filter((field) => field in update);
  await logAudit({
    transaction,
    actorId: actor.id,
    action: 'PRODUCT_LIVE_EDITED_BY_VENDOR',
    entityType: 'Product',
    entityId: product.id,
    metadata: {
      vendorId: product.vendorId,
      name: typeof update.name === 'string' ? update.name : product.name,
      changedFields: shown,
      ...(text.length && {
        before: Object.fromEntries(text.map((field) => [field, (product as unknown as Record<string, unknown>)[field] ?? null])),
        after: Object.fromEntries(text.map((field) => [field, update[field] ?? null])),
      }),
    },
  });
  const notify = () => {
    void notifyAdminsOfVendorEdit({
      productId: product.id,
      productName: typeof update.name === 'string' ? update.name : product.name,
      vendorId: product.vendorId!,
      changes: shown.join(', '),
    });
  };
  if (transaction) transaction.afterCommit(notify);
  else notify();
}
