import { Op } from 'sequelize';
import { Vendor } from '@database/models/vendor.model';
import { VENDOR_STATUS } from '@core/constants/statuses';
import { logAudit } from '@modules/audit/audit.service';
import { notificationsService } from '@modules/notifications/notifications.service';
import { findVendorOwnerUserId } from '@modules/notifications/orderNotifications';

/**
 * Ends a suspension whose date has passed. One conditional UPDATE, so a server and the background
 * job (or two servers) racing on the same store restore it once. Returns true when this call did it.
 */
export async function restoreVendorIfSuspensionExpired(vendorId: string): Promise<boolean> {
  const [changed] = await Vendor.update(
    { status: VENDOR_STATUS.APPROVED, suspensionReason: null, suspendedUntil: null },
    { where: { id: vendorId, status: VENDOR_STATUS.SUSPENDED, suspendedUntil: { [Op.lte]: new Date() } } },
  );
  if (!changed) return false;
  const ownerId = await findVendorOwnerUserId(vendorId);
  if (ownerId) {
    // The store was restored by the clock, so the audit row names its owner, and says it was automatic.
    await logAudit({ actorId: ownerId, action: 'VENDOR_SUSPENSION_EXPIRED', entityType: 'Vendor', entityId: vendorId, metadata: { vendorId, automatic: true } });
    const vendor = await Vendor.findByPk(vendorId, { attributes: ['businessName'] });
    void notificationsService.sendVendorApproved(ownerId, vendorId, { businessName: vendor?.businessName ?? '' });
  }
  return true;
}
