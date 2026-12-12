import { extraVendorConditions, type VendorListExtras } from './vendorListFilters';
import { escapeLikePattern } from '@modules/search/search.utils';
import { BaseRepository } from '@core/repository/BaseRepository';
import { Vendor } from '@database/models/vendor.model';
import { Op } from 'sequelize';
import { sequelize } from '@database/models';
import type { PayoutFrequency, VendorEntityType, VendorStatus } from '@core/constants/statuses';

export type VendorListFilters = {
  status?: VendorStatus;
  entityType?: VendorEntityType;
  /** Only vendors whose KYC documents are all verified (those that can sell). */
  kycVerified?: boolean;
  codEnabled?: boolean;
  payoutFrequency?: PayoutFrequency;
  state?: string;
  createdFrom?: Date;
  createdTo?: Date;
  search?: string;
  extras?: VendorListExtras;
};

/** Where an export page left off: the id of the last row sent (newest-first order). */
export type VendorListCursor = string;

/** Payout bank details (account number, IFSC) stay on the store page's masked Bank tab, never in a list. */
const LIST_EXCLUDED = ['bankDetails'];

/** The list's filters as one where-clause, shared by the paged list and the export. */
function listWhere(filters: VendorListFilters): Record<string | symbol, unknown> {
  const where: Record<string | symbol, unknown> = {};
  const narrowing = extraVendorConditions(filters.extras ?? {});
  if (narrowing.length) where[Op.and] = narrowing;

  if (filters.status) where.status = filters.status;
  if (filters.entityType) where.entityType = filters.entityType;
  if (filters.kycVerified !== undefined) where.kycVerified = filters.kycVerified;
  if (filters.codEnabled !== undefined) where.codEnabled = filters.codEnabled;
  if (filters.payoutFrequency) where.payoutFrequency = filters.payoutFrequency;
  if (filters.state) where.state = { [Op.iLike]: `%${escapeLikePattern(filters.state)}%` };

  if (filters.createdFrom || filters.createdTo) {
    const createdAt: Record<symbol, Date> = {};
    if (filters.createdFrom) createdAt[Op.gte] = filters.createdFrom;
    if (filters.createdTo) createdAt[Op.lte] = filters.createdTo;
    where.createdAt = createdAt;
  }

  if (filters.search) {
    // Wildcards typed by the user are literal characters, not patterns.
    const like = `%${escapeLikePattern(filters.search)}%`;
    where[Op.or] = [
      { businessName: { [Op.iLike]: like } },
      { slug: { [Op.iLike]: like } },
      { gstNumber: { [Op.iLike]: like } },
      { state: { [Op.iLike]: like } },
      { city: { [Op.iLike]: like } },
    ];
  }
  return where;
}

export class VendorsRepository extends BaseRepository<Vendor> {
  constructor() {
    super(Vendor);
  }

  /** One page of stores and the total. Payout bank details are never part of a list. */
  async findWithFilters(filters: VendorListFilters & {
    /** Exactly this vendor. */
    id?: string;
    /** Picker mode: only id and name, sorted by name (stable with the id), so pages never repeat. */
    light?: boolean;
    limit: number;
    offset: number;
  }) {
    const where = listWhere(filters);
    if (filters.id) where.id = filters.id;
    return this.model.findAndCountAll({
      where,
      limit: filters.limit,
      offset: filters.offset,
      attributes: filters.light ? ['id', 'businessName'] : { exclude: LIST_EXCLUDED },
      order: filters.light ? [['businessName', 'ASC'], ['id', 'ASC']] : [['createdAt', 'DESC'], ['id', 'ASC']],
    });
  }

  /**
   * The next page of an export, newest first, starting after `after`. Read by position rather than by OFFSET and
   * without a count, so each page of a long file costs the same index read however deep it is.
   */
  async findPageAfter(filters: VendorListFilters, after: VendorListCursor | null, limit: number) {
    const where = listWhere(filters);
    if (after) {
      // Compared with the stored row itself: timestamps keep microseconds, which a JavaScript date would round away.
      const before = sequelize.literal(
        `("Vendor"."createdAt", "Vendor"."id") < (SELECT "createdAt", id FROM vendors WHERE id = ${sequelize.escape(after)})`,
      );
      where[Op.and] = [...((where[Op.and] as unknown[] | undefined) ?? []), before];
    }
    return this.model.findAll({
      where,
      limit,
      attributes: { exclude: LIST_EXCLUDED },
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
    });
  }

  async findBySlug(slug: string) {
    return this.model.findOne({ where: { slug } });
  }
}

export const vendorsRepository = new VendorsRepository();
