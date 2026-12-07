import { Vendor } from '@database/models/vendor.model';
import { logAudit } from '@modules/audit/audit.service';
import { changesOf } from '@modules/audit/auditDiff';

/** The store fields an admin edit may change and the activity log shows (contact details and bank numbers are left out). */
const TRACKED = ['businessName', 'description', 'commissionRate', 'returnShippingFee', 'codEnabled', 'entityType', 'gstNumber', 'state', 'payoutFrequency'] as const;

const snapshot = async (vendorId: string): Promise<Record<string, unknown>> => {
  const vendor = await Vendor.findByPk(vendorId, { attributes: [...TRACKED, 'bankDetails'] });
  return vendor ? { ...vendor.get({ plain: true }), bankDetails: JSON.stringify(vendor.bankDetails ?? {}) } : {};
};

/** Runs an admin's edit of a store and records what changed, as before and after. Bank numbers are never logged, only that they changed. */
export async function withEditAudit<T>(vendorId: string, actorId: string, run: () => Promise<T>): Promise<T> {
  const before = await snapshot(vendorId);
  const result = await run();
  const after = await snapshot(vendorId);
  const diff = changesOf(before, after, [...TRACKED, 'bankDetails']);
  if (diff.before.bankDetails !== undefined) {
    diff.before.bankDetails = 'changed';
    diff.after.bankDetails = 'changed';
  }
  if (Object.keys(diff.after).length) {
    await logAudit({ actorId, action: 'VENDOR_EDITED_BY_ADMIN', entityType: 'Vendor', entityId: vendorId, metadata: { vendorId, ...diff } });
  }
  return result;
}
