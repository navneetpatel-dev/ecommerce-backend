import { escapeLikePattern } from '@modules/search/search.utils';
import { Op } from 'sequelize';
import { User } from '@database/models/user.model';
import { Role } from '@database/models/role.model';
import { ROLES, USER_STATUS } from '@core/constants/statuses';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
/** Server-owned eligibility: callers cannot remove the role/status/unlinked filters. */
export async function vendorOwnerCandidates(query: { page: number; limit: number; search?: string; id?: string }) {
  const where: Record<string | symbol, unknown> = { status: USER_STATUS.ACTIVE, vendorId: null, ...(query.id ? { id: query.id } : {}) };
  const search = query.search ? escapeLikePattern(query.search) : '';
  if (search) where[Op.or] = [{ name: { [Op.iLike]: `%${search}%` } }, { email: { [Op.iLike]: `%${search}%` } }];
  const { rows, count } = await User.findAndCountAll({
    where,
    attributes: ['id', 'name', 'email'],
    include: [{ model: Role, as: 'role', where: { name: ROLES.CUSTOMER }, attributes: [] }],
    order: [
      ['name', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: query.limit,
    offset: paginationOffset(query.page, query.limit),
  });
  return {
    users: rows.map((user) => ({ id: String(user.id), name: user.name, email: user.email })),
    pagination: buildPaginationMeta(count, query.page, query.limit),
  };
}
