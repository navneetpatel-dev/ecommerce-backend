import type { Transaction } from 'sequelize';
import { Role } from '@database/models/role.model';
import { User } from '@database/models/user.model';
import { ERROR_CODES } from '@core/constants/errors';
import { ROLES } from '@core/constants/statuses';
import { AppError } from '@core/errors/AppError';
import { NotFoundError } from '@core/errors';

export const SUPER_ADMIN_PROTECTED = 'A Super Admin account cannot be changed this way.';

/** The error every admin action answers with when its target is a Super Admin. */
export const superAdminProtected = () => new AppError(SUPER_ADMIN_PROTECTED, 403, ERROR_CODES.SUPER_ADMIN_PROTECTED);

const roleOf = async (userId: string, transaction?: Transaction): Promise<string | null> => {
  const user = await User.findByPk(userId, { attributes: ['id'], include: [{ model: Role, as: 'role', attributes: ['name'] }], ...(transaction ? { transaction } : {}) });
  return (user as (User & { role?: { name?: string } }) | null)?.role?.name ?? null;
};

/** For anything that changes, ends, exports or writes about an account: never a Super Admin's. A missing account is left for the caller to report. */
export async function assertNotSuperAdmin(userId: string, transaction?: Transaction): Promise<void> {
  if ((await roleOf(userId, transaction)) === ROLES.SUPER_ADMIN) throw superAdminProtected();
}

/** For read-only customer views: a Super Admin's account answers exactly like an account that does not exist. */
export async function assertCustomerVisible(userId: string): Promise<void> {
  if ((await roleOf(userId)) === ROLES.SUPER_ADMIN) throw new NotFoundError('User');
}
