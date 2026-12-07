import { QueryTypes, type Transaction } from 'sequelize';
import { sequelize } from '@database/models';
import { sanitizeAuditMetadata, REDACTED } from '@modules/audit/auditSanitize';

/** Text that stands where a customer's own words were. */
export const REMOVED_NOTICE = 'This content was removed when the customer account was deleted.';
/** The name shown wherever a deleted customer's work remains (reviews, tickets, invoices). */
export const DELETED_USER_NAME = 'Deleted User';
/**
 * How long after a delivery attempt its photo is kept as proof for a return or chargeback. After this, and with
 * no open return or return-to-origin on the parcel, the photo goes with the rest of the customer's media.
 */
export const DELIVERY_PROOF_DAYS = 120;
const EMAIL_PATTERN = '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}';

type Row = Record<string, unknown>;

export interface ScrubInput {
  userId: string;
  originalEmail: string;
  originalName: string;
}

/** Every web address found anywhere inside a piece of JSON (review media, return photos). */
function urlsIn(value: unknown): string[] {
  if (typeof value === 'string') return /^https?:\/\//.test(value) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(urlsIn);
  if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>).flatMap(urlsIn);
  return [];
}

const select = <T = Row>(sql: string, replacements: Record<string, unknown>, transaction: Transaction): Promise<T[]> =>
  sequelize.query(sql, { type: QueryTypes.SELECT, replacements, transaction }) as Promise<T[]>;
const run = (sql: string, replacements: Record<string, unknown>, transaction: Transaction) =>
  sequelize.query(sql, { replacements, transaction });

/** Things that exist only for this person: gone entirely. */
async function deletePersonalRows(userId: string, t: Transaction): Promise<void> {
  const r = { userId };
  await run(`DELETE FROM user_devices WHERE "userId" = :userId`, r, t);
  await run(`DELETE FROM push_subscriptions WHERE "userId" = :userId`, r, t);
  await run(`DELETE FROM in_app_notifications WHERE "userId" = :userId`, r, t);
  await run(`DELETE FROM recently_viewed_items WHERE "userId" = :userId`, r, t);
  await run(`DELETE FROM ticket_reads WHERE "userId" = :userId`, r, t);
  await run(`DELETE FROM review_votes WHERE "userId" = :userId`, r, t);
  await run(`DELETE FROM cart_items WHERE "cartId" IN (SELECT id FROM carts WHERE "userId" = :userId)`, r, t);
  await run(`DELETE FROM carts WHERE "userId" = :userId`, r, t);
  await run(`DELETE FROM wishlist_items WHERE "wishlistId" IN (SELECT id FROM wishlists WHERE "userId" = :userId)`, r, t);
  await run(`DELETE FROM wishlists WHERE "userId" = :userId`, r, t);
  await run(`DELETE FROM admin_notes WHERE "entityType" = 'USER' AND "entityId" = :userId`, r, t);
  await run(`DELETE FROM admin_entity_tags WHERE "entityType" = 'USER' AND "entityId" = :userId`, r, t);
}

/** Copies of the customer's address kept elsewhere: by email, in the mail log, in the suppression list. */
async function scrubContactCopies(input: ScrubInput, t: Transaction): Promise<void> {
  const r = { userId: input.userId, email: input.originalEmail.toLowerCase() };
  await run(`UPDATE notification_logs SET "recipientEmail" = NULL, payload = NULL WHERE "userId" = :userId`, r, t);
  await run(`DELETE FROM newsletter_subscribers WHERE lower(email) = :email`, r, t);
  await run(`DELETE FROM stock_alerts WHERE "userId" = :userId OR lower("guestEmail") = :email`, r, t);
  await run(`DELETE FROM contact_messages WHERE "userId" = :userId OR lower(email) = :email`, r, t);
  await run(`DELETE FROM email_suppressions WHERE lower(email) = :email`, r, t);
}

/** Activity-log entries about or by this customer: contact details masked, their email and name removed from any text. */
async function scrubAuditLogs(input: ScrubInput, t: Transaction): Promise<void> {
  const rows = await select<{ id: string; entityType: string; metadata: Record<string, unknown> | null }>(
    `SELECT id, "entityType", metadata FROM audit_logs WHERE ("entityType" IN ('User', 'UserWallet') AND "entityId" = :userId) OR metadata->>'userId' = :userId`,
    { userId: input.userId },
    t,
  );
  const email = new RegExp(input.originalEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const name = input.originalName.trim().length >= 3 ? new RegExp(input.originalName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi') : null;
  for (const row of rows) {
    let text = JSON.stringify(sanitizeAuditMetadata(row.metadata ?? {}, row.entityType)).replace(email, REDACTED);
    if (name) text = text.replace(name, DELETED_USER_NAME);
    await run(`UPDATE audit_logs SET metadata = CAST(:metadata AS jsonb) WHERE id = :id`, { id: row.id, metadata: text }, t);
  }
}

/** Support tickets and bug reports: the shell stays for metrics, the customer's words and files do not. */
async function scrubSupport(userId: string, t: Transaction): Promise<string[]> {
  const r = { userId, notice: REMOVED_NOTICE };
  const files = await select<{ url: string }>(
    `SELECT url FROM ticket_attachments WHERE "ticketId" IN (SELECT id FROM support_tickets WHERE "customerId" = :userId)
        OR "messageId" IN (SELECT id FROM ticket_messages WHERE "senderId" = :userId)
     UNION SELECT url FROM bug_report_attachments WHERE "bugReportId" IN (SELECT id FROM bug_reports WHERE "reporterId" = :userId)`,
    r,
    t,
  );
  await run(
    `DELETE FROM ticket_attachments WHERE "ticketId" IN (SELECT id FROM support_tickets WHERE "customerId" = :userId)
        OR "messageId" IN (SELECT id FROM ticket_messages WHERE "senderId" = :userId)`,
    r,
    t,
  );
  await run(`UPDATE ticket_messages SET body = :notice WHERE "senderId" = :userId`, r, t);
  await run(`UPDATE support_tickets SET subject = :notice, description = :notice WHERE "customerId" = :userId`, r, t);
  await run(`DELETE FROM bug_report_attachments WHERE "bugReportId" IN (SELECT id FROM bug_reports WHERE "reporterId" = :userId)`, r, t);
  await run(`UPDATE bug_report_comments SET body = :notice WHERE "authorId" = :userId`, r, t);
  await run(`UPDATE bug_reports SET "pageUrl" = NULL, "userAgent" = NULL WHERE "reporterId" = :userId`, r, t);
  return files.map((file) => file.url);
}

/** Reviews keep their rating and text; the pictures and videos go. Returns also lose the customer's photos and wording. */
async function scrubUserContent(userId: string, t: Transaction): Promise<string[]> {
  const r = { userId, notice: REMOVED_NOTICE };
  const reviewMedia = await select<{ media: unknown }>(`SELECT media FROM reviews WHERE "userId" = :userId`, r, t);
  const returnMedia = await select<{ photoUrls: unknown }>(`SELECT "photoUrls" FROM return_requests WHERE "userId" = :userId`, r, t);
  await run(`UPDATE reviews SET media = '[]'::jsonb WHERE "userId" = :userId`, r, t);
  await run(`UPDATE return_requests SET "photoUrls" = '[]'::jsonb, reason = :notice WHERE "userId" = :userId`, r, t);
  await run(
    `UPDATE gift_cards SET "recipientEmail" = :removed, "recipientName" = NULL, message = NULL WHERE "purchaserId" = :userId OR "redeemedByUserId" = :userId`,
    { ...r, removed: 'removed@anonymized.invalid' },
    t,
  );
  await run(`UPDATE wallet_ledgers SET description = regexp_replace(description, '${EMAIL_PATTERN}', :removed, 'g') WHERE "userId" = :userId AND description ~ '${EMAIL_PATTERN}'`, { ...r, removed: REDACTED }, t);
  return [...reviewMedia.flatMap((row) => urlsIn(row.media)), ...returnMedia.flatMap((row) => urlsIn(row.photoUrls))];
}

/** Orders and invoices stay (tax and accounting law); the buyer's name, phone, email and street address on them do not. The buyer's GSTIN and state stay. */
async function scrubInvoiceBuyer(userId: string, t: Transaction): Promise<void> {
  const r = { userId, name: DELETED_USER_NAME };
  await run(
    `UPDATE sub_orders so SET "taxInvoiceSnapshot" = jsonb_set(so."taxInvoiceSnapshot", '{parties,recipientAddress}',
         jsonb_build_object('line1', 'Removed', 'line2', NULL, 'city', 'Removed',
           'state', so."taxInvoiceSnapshot" #>> '{parties,recipientAddress,state}', 'pincode', '000000',
           'country', so."taxInvoiceSnapshot" #>> '{parties,recipientAddress,country}'))
       FROM orders o
      WHERE so."orderId" = o.id AND o."userId" = :userId
        AND jsonb_typeof(so."taxInvoiceSnapshot" #> '{parties,recipientAddress}') = 'object'`,
    r,
    t,
  );
  await run(`UPDATE orders SET "giftMessage" = NULL WHERE "userId" = :userId`, r, t);
}

/**
 * Delivery-attempt photos are logistics proof. Kept while the parcel is part of an open return or return-to-origin
 * claim, or inside the return/chargeback window; otherwise removed with the customer's other media.
 */
async function scrubDeliveryPhotos(userId: string, t: Transaction): Promise<string[]> {
  const r = { userId, days: DELIVERY_PROOF_DAYS };
  const expired = await select<{ id: string; photoUrl: string }>(
    `SELECT sa.id, sa."photoUrl"
       FROM shipment_attempts sa
       JOIN shipments sh ON sh.id = sa."shipmentId"
       JOIN sub_orders so ON so.id = sh."subOrderId"
       JOIN orders o ON o.id = so."orderId"
      WHERE o."userId" = :userId AND sa."photoUrl" IS NOT NULL
        AND sa."attemptedAt" < now() - make_interval(days => :days)
        AND sh.status NOT IN ('RTO_INITIATED')
        AND NOT EXISTS (SELECT 1 FROM return_requests rr WHERE rr."subOrderId" = so.id AND rr.status IN ('REQUESTED', 'APPROVED', 'PICKUP_SCHEDULED', 'RECEIVED'))`,
    r,
    t,
  );
  if (expired.length) await run(`UPDATE shipment_attempts SET "photoUrl" = NULL WHERE id IN (:ids)`, { ids: expired.map((row) => row.id) }, t);
  return expired.map((row) => row.photoUrl);
}

/**
 * The database part of anonymizing a customer, all inside the caller's transaction. Returns the stored files
 * to delete once it commits, so a rolled-back erasure never loses a file.
 */
export async function scrubCustomerData(input: ScrubInput, t: Transaction): Promise<string[]> {
  await deletePersonalRows(input.userId, t);
  await scrubContactCopies(input, t);
  await scrubAuditLogs(input, t);
  const files = [...(await scrubSupport(input.userId, t)), ...(await scrubUserContent(input.userId, t)), ...(await scrubDeliveryPhotos(input.userId, t))];
  await scrubInvoiceBuyer(input.userId, t);
  return files;
}
