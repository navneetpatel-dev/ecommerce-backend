import { extraVendorConditions, type VendorListExtras } from './vendorListFilters';
import { escapeLikePattern } from '@modules/search/search.utils';
import { BaseRepository } from '@core/repository/BaseRepository';
import { Vendor } from '@database/models/vendor.model';
import { Op } from 'sequelize';
import type { PayoutFrequency, VendorEntityType, VendorStatus } from '@core/constants/statuses';

export class VendorsRepository extends BaseRepository<Vendor> {
  constructor() {
    super(Vendor);
  }

  async findWithFilters(filters: {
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
    /** Exactly this vendor. */
    id?: string;
    /** Picker mode: only id and name, sorted by name (stable with the id), so pages never repeat. */
    light?: boolean;
    extras?: VendorListExtras;
    limit: number;
    offset: number;
  }) {
    const where: Record<string | symbol, unknown> = {};
    const narrowing = extraVendorConditions(filters.extras ?? {});
    if (narrowing.length) where[Op.and] = narrowing;

    if (filters.id) {
      where.id = filters.id;
    }

    if (filters.status) {
      where.status = filters.status;
    }

    if (filters.entityType) {
      where.entityType = filters.entityType;
    }

    if (filters.kycVerified !== undefined) {
      where.kycVerified = filters.kycVerified;
    }

    if (filters.codEnabled !== undefined) {
      where.codEnabled = filters.codEnabled;
    }

    if (filters.payoutFrequency) {
      where.payoutFrequency = filters.payoutFrequency;
    }

    if (filters.state) {
      where.state = { [Op.iLike]: `%${escapeLikePattern(filters.state)}%` };
    }

    if (filters.createdFrom || filters.createdTo) {
      const createdAt: Record<symbol, Date> = {};
      if (filters.createdFrom) createdAt[Op.gte] = filters.createdFrom;
      if (filters.createdTo) createdAt[Op.lte] = filters.createdTo;
      where.createdAt = createdAt;
    }

    // Wildcards typed by the user are literal characters, not patterns.
    const like = filters.search ? escapeLikePattern(filters.search) : '';
    if (filters.search) {
      where[Op.or] = [
        { businessName: { [Op.iLike]: `%${like}%` } },
        { slug: { [Op.iLike]: `%${like}%` } },
        { gstNumber: { [Op.iLike]: `%${like}%` } },
        { state: { [Op.iLike]: `%${like}%` } },
        { city: { [Op.iLike]: `%${like}%` } },
      ];
    }

    return this.model.findAndCountAll({
      where,
      limit: filters.limit,
      offset: filters.offset,
      ...(filters.light ? { attributes: ['id', 'businessName'] } : {}),
      order: filters.light ? [['businessName', 'ASC'], ['id', 'ASC']] : [['createdAt', 'DESC'], ['id', 'ASC']],
    });
  }

  async findBySlug(slug: string) {
    return this.model.findOne({ where: { slug } });
  }
}

export const vendorsRepository = new VendorsRepository();
