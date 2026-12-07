import { Op } from 'sequelize';
import { z } from 'zod';
import { Vendor } from '@database/models/vendor.model';
import { VendorDocument } from '@database/models/vendorDocument.model';
import { NotFoundError } from '@core/errors';
import { logAudit } from '@modules/audit/audit.service';
import { inAppNotificationsService } from '@modules/notifications/inAppNotifications.service';
import { notificationsService } from '@modules/notifications/notifications.service';
import { findSuperAdminUserIds, findVendorOwnerUserId } from '@modules/notifications/orderNotifications';

export const DocumentExpiryParamsSchema = z.object({ id: z.string().uuid(), documentId: z.string().uuid() }).strict();
/** A calendar date (YYYY-MM-DD), or null to say the document does not lapse. */
export const DocumentExpirySchema = z.object({ expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date as YYYY-MM-DD').nullable() }).strict();

const DAY = 86_400_000;
/** Reminders go out this many days before the date, and once more when it has passed. */
export const EXPIRY_STAGES = [{ stage: 1, days: 30 }, { stage: 2, days: 7 }] as const;

const label = (type: string) => type.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/** The stage a document is at today: 0 not yet due, 1 within 30 days, 2 within 7, 3 expired. */
export function expiryStage(expiresAt: string, today = new Date()): number {
  const days = Math.floor((Date.parse(`${expiresAt}T00:00:00Z`) - Date.parse(`${dayOf(today)}T00:00:00Z`)) / DAY);
  if (days < 0) return 3;
  if (days <= 7) return 2;
  if (days <= 30) return 1;
  return 0;
}

/** Sets or clears the day a store's document lapses. Reminders start over for the new date. */
export async function setDocumentExpiry(vendorId: string, documentId: string, expiresAt: string | null, actorId: string): Promise<VendorDocument> {
  const document = await VendorDocument.findOne({ where: { id: documentId, vendorId } });
  if (!document) throw new NotFoundError('Document');
  const before = document.expiresAt ?? null;
  await document.update({ expiresAt, expiryAlertStage: 0 });
  await logAudit({ actorId, action: 'VENDOR_DOCUMENT_EXPIRY_SET', entityType: 'VendorDocument', entityId: documentId, metadata: { vendorId, before: { expiresAt: before }, after: { expiresAt } } });
  return document;
}

const phrase = (expiresAt: string, stage: number) => (stage === 3 ? `expired on ${expiresAt}` : `expires on ${expiresAt}`);

async function alert(document: VendorDocument, stage: number): Promise<void> {
  const vendor = await Vendor.findByPk(document.vendorId, { attributes: ['id', 'businessName'] });
  if (!vendor || !document.expiresAt) return;
  const documentLabel = label(document.type);
  const expiryPhrase = phrase(document.expiresAt, stage);
  const owner = await findVendorOwnerUserId(vendor.id);
  if (owner) {
    await notificationsService
      .enqueue({ userId: owner, type: 'KYC_DOCUMENT_EXPIRING', referenceType: 'VendorDocument', referenceId: `${document.id}:${document.expiresAt}:${stage}`, templateData: { businessName: vendor.businessName, documentLabel, expiryPhrase } })
      .catch(() => undefined);
  }
  const admins = await findSuperAdminUserIds(10);
  await inAppNotificationsService.bulkCreate(
    admins.map((userId) => ({ userId, broadcastId: null, title: `${documentLabel} ${expiryPhrase}`, message: `${vendor.businessName}: ${documentLabel.toLowerCase()} ${expiryPhrase}.`, category: 'KYC_EXPIRY' })),
  );
}

/** Finds documents whose reminder is due and sends it, once per step. Safe to run on every server and as often as wanted. */
export async function sendDueExpiryAlerts(now = new Date(), batch = 200): Promise<number> {
  const horizon = dayOf(new Date(now.getTime() + 30 * DAY));
  const due = await VendorDocument.findAll({ where: { expiresAt: { [Op.ne]: null, [Op.lte]: horizon }, expiryAlertStage: { [Op.lt]: 3 } }, limit: batch, order: [['expiresAt', 'ASC']] });
  let sent = 0;
  for (const document of due) {
    const stage = expiryStage(document.expiresAt!, now);
    if (stage <= document.expiryAlertStage) continue;
    // One conditional update claims the step, so two servers never send the same reminder twice.
    const [claimed] = await VendorDocument.update({ expiryAlertStage: stage }, { where: { id: document.id, expiryAlertStage: { [Op.lt]: stage } } });
    if (!claimed) continue;
    await alert(document, stage);
    sent += 1;
  }
  return sent;
}
