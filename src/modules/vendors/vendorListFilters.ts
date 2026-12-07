import { Op } from 'sequelize';
import { carriesTag } from '@modules/adminTags/tagFilter';

/** The Super Admin's extra narrowing of the store list. */
export type VendorListExtras = { tag?: string; restricted?: boolean; suspendedUntilBefore?: Date };

/** Where-clause parts, ANDed with the list's other filters. */
export function extraVendorConditions(extras: VendorListExtras): unknown[] {
  const parts: unknown[] = [];
  if (extras.tag) parts.push(carriesTag('VENDOR', 'Vendor', extras.tag));
  if (extras.restricted !== undefined) parts.push({ restrictedAt: extras.restricted ? { [Op.ne]: null } : null });
  if (extras.suspendedUntilBefore) parts.push({ suspendedUntil: { [Op.lte]: extras.suspendedUntilBefore } });
  return parts;
}
