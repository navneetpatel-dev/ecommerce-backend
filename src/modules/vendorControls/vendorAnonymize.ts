import { z } from 'zod';
import { sequelize } from '@database/models';
import { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { VendorDocument } from '@database/models/vendorDocument.model';
import { USER_STATUS, VENDOR_STATUS } from '@core/constants/statuses';
import { ForbiddenError, NotFoundError, ValidationError } from '@core/errors';
import { deleteS3ObjectsByUrls } from '@core/s3';
import { logAudit } from '@modules/audit/audit.service';
import { authRepository } from '@modules/auth/auth.repository';
import { notificationsService } from '@modules/notifications/notifications.service';
import { businessNameKey } from '@modules/vendors/vendorBusinessName';
import { adminReason } from '@modules/userControls/userControls.dto';
import { DELETED_USER_NAME, scrubCustomerData } from '@modules/userControls/anonymizeScrub';
import { assertVendorSettled } from '@modules/userControls/deletionGuards';

export const AnonymizeVendorSchema = z
  .object({
    confirmName: z
      .string()
      .trim()
      .min(1, 'Store name is required')
      .max(200, 'Store name must be at most 200 characters'),
    reason: adminReason,
  })
  .strict();
export type AnonymizeVendorRequest = z.infer<typeof AnonymizeVendorSchema>;

/** Store names and public addresses are unique, so each erased store keeps a short, meaningless tag of its own. */
export const deletedStoreName = (vendorId: string) => `Deleted Store ${vendorId.slice(0, 8)}`;

/**
 * Erases what identifies a store and the people who sign in to it (names, contact details, address, bank account,
 * identity documents, pictures) and keeps what the business must keep by law: orders, payouts, commission ledgers
 * and tax invoices, with the store's GSTIN. Irreversible, so the admin types the store's name, and it is refused
 * while orders, commission or payouts are still open.
 */
export async function anonymizeVendor(vendorId: string, data: AnonymizeVendorRequest, actor: { id: string }): Promise<void> {
  const mails: Array<{ email: string; userId: string }> = [];
  const files = await sequelize.transaction(async (t) => {
    const vendor = await Vendor.findByPk(vendorId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!vendor) throw new NotFoundError('Vendor');
    if (vendor.anonymizedAt) throw new ValidationError('This store is already anonymized');
    if (data.confirmName.toLowerCase() !== vendor.businessName.toLowerCase()) throw new ValidationError({ confirmName: ["That is not this store's name"] });
    await assertVendorSettled(vendorId);

    const people = await User.findAll({ where: { vendorId }, transaction: t, lock: { level: t.LOCK.UPDATE, of: User } });
    if (people.some((person) => person.id === actor.id)) throw new ForbiddenError('You cannot anonymize the store your own account belongs to');
    const removed: string[] = [];
    for (const person of people) {
      removed.push(...(await scrubCustomerData({ userId: person.id, originalEmail: person.email, originalName: person.name }, t)));
      mails.push({ email: person.email, userId: person.id });
      await authRepository.deleteRefreshTokensByUser(person.id, { transaction: t });
      await person.update(
        {
          name: DELETED_USER_NAME,
          email: `anonymized-${person.id}@anonymized.invalid`,
          phone: null,
          avatarUrl: null,
          passwordHash: null,
          googleId: null,
          emailVerified: false,
          emailMarketingConsent: false,
          emailSuppressed: true,
          status: USER_STATUS.BLOCKED,
          blockedReason: 'Store anonymized',
          blockedAt: new Date(),
          blockedUntil: null,
          blockedBy: actor.id,
          anonymizedAt: new Date(),
          sessionVersion: (person.sessionVersion ?? 0) + 1,
        },
        { transaction: t },
      );
    }

    const documents = await VendorDocument.findAll({ where: { vendorId }, attributes: ['id', 'url'], transaction: t });
    removed.push(...documents.map((document) => document.url), ...[vendor.logoUrl, vendor.bannerUrl].filter((url): url is string => Boolean(url)));
    await VendorDocument.destroy({ where: { vendorId }, transaction: t });
    await sequelize.query(`DELETE FROM admin_notes WHERE "entityType" = 'VENDOR' AND "entityId" = :vendorId`, { replacements: { vendorId }, transaction: t });
    await sequelize.query(`DELETE FROM admin_entity_tags WHERE "entityType" = 'VENDOR' AND "entityId" = :vendorId`, { replacements: { vendorId }, transaction: t });

    // The GSTIN stays: it is on the invoices the business must keep.
    await vendor.update(
      {
        businessName: deletedStoreName(vendorId),
        businessNameKey: businessNameKey(deletedStoreName(vendorId)),
        slug: `deleted-store-${vendorId.slice(0, 8)}`,
        addressLine1: null,
        city: null,
        pincode: null,
        bankDetails: {},
        logoUrl: null,
        bannerUrl: null,
        description: null,
        status: VENDOR_STATUS.SUSPENDED,
        suspensionReason: 'Store anonymized',
        suspendedUntil: null,
        anonymizedAt: new Date(),
      },
      { transaction: t },
    );
    await logAudit({
      actorId: actor.id,
      action: 'VENDOR_ANONYMIZED',
      entityType: 'Vendor',
      entityId: vendorId,
      metadata: { vendorId, reason: data.reason, loginsErased: people.length, before: { anonymized: false }, after: { anonymized: true } },
      transaction: t,
    });
    return removed;
  });
  // Files go only once the erasure has committed: a rolled-back erasure must not lose them.
  await deleteS3ObjectsByUrls(files);
  for (const mail of mails) void notificationsService.sendAccountAnonymized(mail.email, mail.userId).catch(() => undefined);
}
