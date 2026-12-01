import type { Transaction } from 'sequelize';
import type { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { Role } from '@database/models/role.model';
import { ROLES } from '@core/constants/statuses';
import { ValidationError } from '@core/errors';
import { roleNameOf } from '@utils/userRole';
/** Restoration cannot revive a deleted store or revive a former administrative role. */
export async function restorationRoleId(user: User, transaction: Transaction): Promise<string> {
  if (user.vendorId) {
    const vendor = await Vendor.findByPk(user.vendorId, { transaction, lock: transaction.LOCK.SHARE });
    if (!vendor || roleNameOf(user) !== ROLES.VENDOR_OWNER)
      throw new ValidationError('The deleted account has an inconsistent vendor association; repair it before restoration');
    return user.roleId;
  }
  const customer = await Role.findOne({ where: { name: ROLES.CUSTOMER }, transaction });
  if (!customer) throw new ValidationError('Default customer role is unavailable');
  return customer.id;
}
