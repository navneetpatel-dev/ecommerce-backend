import { escapeLikePattern } from '@modules/search/search.utils';
import { BaseRepository } from '@core/repository/BaseRepository';
import { User } from '@database/models/user.model';
import { Op } from 'sequelize';
import { extraUserConditions, type UserListExtras } from './userListFilters';
import { ROLES, type UserStatus } from '@core/constants/statuses';

export class UsersRepository extends BaseRepository<User> {
  constructor() {
    super(User);
  }

  async findWithFilters(filters: {
    roleId?: string;
    status?: UserStatus;
    search?: string;
    unlinkedOnly?: boolean;
    accountType?: 'unlinked' | 'vendor_linked';
    emailVerified?: boolean;
    emailMarketingConsent?: boolean;
    createdFrom?: Date;
    createdTo?: Date;
    extras?: UserListExtras;
    limit: number;
    offset: number;
  }) {
    const where: Record<string | symbol, unknown> = {};

    if (filters.roleId) {
      where.roleId = filters.roleId;
    }

    if (filters.status) {
      where.status = filters.status;
    }

    if (filters.unlinkedOnly || filters.accountType === 'unlinked') {
      where.vendorId = null;
    } else if (filters.accountType === 'vendor_linked') {
      where.vendorId = { [Op.ne]: null };
    }

    if (filters.emailVerified !== undefined) {
      where.emailVerified = filters.emailVerified;
    }

    if (filters.emailMarketingConsent !== undefined) {
      where.emailMarketingConsent = filters.emailMarketingConsent;
    }

    if (filters.createdFrom || filters.createdTo) {
      const createdAt: Record<symbol, Date> = {};
      if (filters.createdFrom) createdAt[Op.gte] = filters.createdFrom;
      if (filters.createdTo) createdAt[Op.lte] = filters.createdTo;
      where.createdAt = createdAt;
    }

    if (filters.search) {
      const like = escapeLikePattern(filters.search);
      where[Op.or] = [
        { name: { [Op.iLike]: `%${like}%` } },
        { email: { [Op.iLike]: `%${like}%` } },
        { phone: { [Op.iLike]: `%${like}%` } },
      ];
    }

    const narrowing = extraUserConditions(filters.extras ?? {});
    if (narrowing.length) where[Op.and] = narrowing;

    return this.model.findAndCountAll({
      where,
      limit: filters.limit,
      offset: filters.offset,
      distinct: true,
      col: 'id',
      // Only customers: store owners are managed under Vendors, and Super Admins are in no list.
      include: [{ association: 'role', required: true, where: { name: ROLES.CUSTOMER } }],
      order: [['createdAt', 'DESC'], ['id', 'ASC']],
    });
  }
}

export const usersRepository = new UsersRepository();
