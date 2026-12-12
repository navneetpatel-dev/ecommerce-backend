import { escapeLikePattern } from '@modules/search/search.utils';
import { BaseRepository } from '@core/repository/BaseRepository';
import { User } from '@database/models/user.model';
import { Op } from 'sequelize';
import { sequelize } from '@database/models';
import { extraUserConditions, type UserListExtras } from './userListFilters';
import { ROLES, type UserStatus } from '@core/constants/statuses';

export type UserListFilters = {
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
};

/** Where an export page left off: the id of the last row sent (newest-first order). */
export type UserListCursor = string;

// Only customers: store owners are managed under Vendors, and Super Admins are in no list.
const CUSTOMERS_ONLY = [{ association: 'role', required: true, where: { name: ROLES.CUSTOMER } }];

/** The list's filters as one where-clause, shared by the paged list and the export. */
function listWhere(filters: UserListFilters): Record<string | symbol, unknown> {
  const where: Record<string | symbol, unknown> = {};

  if (filters.roleId) where.roleId = filters.roleId;
  if (filters.status) where.status = filters.status;

  if (filters.unlinkedOnly || filters.accountType === 'unlinked') {
    where.vendorId = null;
  } else if (filters.accountType === 'vendor_linked') {
    where.vendorId = { [Op.ne]: null };
  }

  if (filters.emailVerified !== undefined) where.emailVerified = filters.emailVerified;
  if (filters.emailMarketingConsent !== undefined) where.emailMarketingConsent = filters.emailMarketingConsent;

  if (filters.createdFrom || filters.createdTo) {
    const createdAt: Record<symbol, Date> = {};
    if (filters.createdFrom) createdAt[Op.gte] = filters.createdFrom;
    if (filters.createdTo) createdAt[Op.lte] = filters.createdTo;
    where.createdAt = createdAt;
  }

  if (filters.search) {
    // Wildcards typed by the admin are literal characters; the trigram indexes serve the contains-match.
    const like = `%${escapeLikePattern(filters.search)}%`;
    where[Op.or] = [{ name: { [Op.iLike]: like } }, { email: { [Op.iLike]: like } }, { phone: { [Op.iLike]: like } }];
  }

  const narrowing = extraUserConditions(filters.extras ?? {});
  if (narrowing.length) where[Op.and] = narrowing;
  return where;
}

export class UsersRepository extends BaseRepository<User> {
  constructor() {
    super(User);
  }

  /** One page of the customer list and the total. Each user has one role, so a plain count is exact. */
  async findWithFilters(filters: UserListFilters & { limit: number; offset: number }) {
    return this.model.findAndCountAll({
      where: listWhere(filters),
      limit: filters.limit,
      offset: filters.offset,
      include: CUSTOMERS_ONLY,
      order: [['createdAt', 'DESC'], ['id', 'ASC']],
    });
  }

  /**
   * The next page of an export, newest first, starting after `after`. Read by position rather than by OFFSET and
   * without a count, so each page of a long file costs the same index read however deep it is.
   */
  async findPageAfter(filters: UserListFilters, after: UserListCursor | null, limit: number) {
    const where = listWhere(filters);
    if (after) {
      // Compared with the stored row itself: timestamps keep microseconds, which a JavaScript date would round away.
      const before = sequelize.literal(
        `("User"."createdAt", "User"."id") < (SELECT "createdAt", id FROM users WHERE id = ${sequelize.escape(after)})`,
      );
      where[Op.and] = [...((where[Op.and] as unknown[] | undefined) ?? []), before];
    }
    return this.model.findAll({
      where,
      limit,
      include: CUSTOMERS_ONLY,
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
    });
  }
}

export const usersRepository = new UsersRepository();
