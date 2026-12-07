import { Op } from 'sequelize';
import { Vendor } from '@database/models/vendor.model';

/** What only an admin sees about a store: until when it is suspended, and whether it is restricted or erased. */
export type VendorAdminFields = {
  suspendedUntil: Date | null;
  restrictedAt: Date | null;
  restrictedReason: string | null;
  anonymizedAt: Date | null;
};

/** The same rows with the admin-only fields added, in one query for the whole page. */
export async function withVendorAdminFields<T extends { id: string }>(rows: T[]): Promise<Array<T & VendorAdminFields>> {
  if (!rows.length) return [];
  const found = await Vendor.findAll({
    where: { id: { [Op.in]: rows.map((row) => row.id) } },
    attributes: ['id', 'suspendedUntil', 'restrictedAt', 'restrictedReason', 'anonymizedAt'],
    paranoid: false,
  });
  const byId = new Map(found.map((vendor) => [vendor.id, vendor]));
  return rows.map((row) => {
    const vendor = byId.get(row.id);
    return {
      ...row,
      suspendedUntil: vendor?.suspendedUntil ?? null,
      restrictedAt: vendor?.restrictedAt ?? null,
      restrictedReason: vendor?.restrictedReason ?? null,
      anonymizedAt: vendor?.anonymizedAt ?? null,
    };
  });
}
