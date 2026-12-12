import { Op } from 'sequelize';
import { carriesTag } from '@modules/adminTags/tagFilter';
import type { GetVendorsQuery } from './vendors.dto';
import type { VendorListFilters } from './vendors.repository';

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

/** The admin list's query as repository filters; the Super Admin's extra narrowing (tag, restricted) rides along. */
export function vendorListFilters(query: Omit<GetVendorsQuery, 'page' | 'limit'>): VendorListFilters {
  return {
    status: query.status,
    entityType: query.entityType,
    kycVerified: query.kycVerified,
    codEnabled: query.codEnabled,
    payoutFrequency: query.payoutFrequency,
    state: query.state,
    createdFrom: query.createdFrom,
    createdTo: query.createdTo,
    search: query.search,
    extras: query,
  };
}
