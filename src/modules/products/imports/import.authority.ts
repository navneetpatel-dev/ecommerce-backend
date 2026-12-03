import { Vendor, User, Role } from '@database/models';
import { VENDOR_STATUS } from '@core/constants/statuses';
import { ValidationError } from '@core/errors/ValidationError';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { userHasPermission } from '@middleware/rbac.middleware';
import type { ImportSession } from './import.types';
export async function assertImportVendor(vendorId: string) {
  const vendor = await Vendor.findByPk(vendorId);
  if (!vendor || vendor.status !== VENDOR_STATUS.APPROVED) throw new ValidationError('Select an approved, available vendor.');
  return vendor;
}
/** An old queued session never retains permissions after its owner loses access. */
export async function assertImportAuthority(session: ImportSession, managerId: string | null | undefined = session.data.committedByManagerId) {
  await assertImportVendor(session.vendorId);
  const user = await User.findByPk(managerId ?? session.actorId, { include: [{ model: Role, as: 'role' }] });
  const role = (user as (User & { role?: Role }) | null)?.role;
  const actor = user && role ? { id: user.id, roleId: user.roleId, role: { name: role.name }, vendorId: user.vendorId } : null;
  if (
    !actor ||
    user?.status !== 'ACTIVE' ||
    !(await userHasPermission(actor, PERMISSIONS.PRODUCT_CREATE)) ||
    (managerId || session.data.onBehalf ? !(await userHasPermission(actor, PERMISSIONS.PRODUCT_MANAGE)) : user.vendorId !== session.vendorId)
  )
    throw new ValidationError('The import owner no longer has permission to create products for this vendor.');
}
