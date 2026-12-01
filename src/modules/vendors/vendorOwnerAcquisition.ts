import type { Transaction } from 'sequelize';
import { User } from '@database/models/user.model';
import { Role } from '@database/models/role.model';
import { ValidationError } from '@core/errors/ValidationError';
import { ROLES, USER_STATUS } from '@core/constants/statuses';
/** Both admin and self-service registration must acquire the same row before creating a store. */
export async function lockEligibleVendorOwner(userId: string, transaction: Transaction) {
  const user = await User.findByPk(userId, {
    include: [{ model: Role, as: 'role' }],
    transaction,
    lock: { level: transaction.LOCK.UPDATE, of: User },
  });
  if (!user) throw new ValidationError({ existingUserId: ['Selected user was not found'] });
  if (user.status !== USER_STATUS.ACTIVE) throw new ValidationError({ existingUserId: ['Selected user account is blocked'] });
  if (user.vendorId) throw new ValidationError({ existingUserId: ['Selected user is already linked to a vendor store'] });
  if (user.role?.name !== ROLES.CUSTOMER)
    throw new ValidationError({ existingUserId: ['Only customer accounts can be linked as a new store owner'] });
  return user;
}
