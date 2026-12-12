import { z } from 'zod';
import type { Transaction } from 'sequelize';
import { ForbiddenError, NotFoundError } from '@core/errors';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { userHasPermission } from '@middleware/rbac.middleware';
import { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { assertNotSuperAdmin } from '@modules/userControls/adminTarget';
import type { AdminEntityType } from '@database/models/adminNote.model';

/** The path says `user` or `vendor`; the database and the audit log use the upper-case word. */
export const EntityKindParam = z.enum(['user', 'vendor']).transform((kind): AdminEntityType => (kind === 'user' ? 'USER' : 'VENDOR'));

export const EntityParamsSchema = z.object({ entityType: EntityKindParam, entityId: z.string().uuid() }).strict();

type Caller = { id: string; roleId?: string; role: { name: string } };

const PERMISSION_FOR: Record<AdminEntityType, typeof PERMISSIONS.USER_MANAGE | typeof PERMISSIONS.VENDOR_MANAGE> = {
  USER: PERMISSIONS.USER_MANAGE,
  VENDOR: PERMISSIONS.VENDOR_MANAGE,
};

/** Notes and tags on a user need user.manage; on a vendor, vendor.manage. The route only checks that the caller has one. */
export async function assertCanManageEntity(caller: Caller, type: AdminEntityType): Promise<void> {
  if (!(await userHasPermission(caller, PERMISSION_FOR[type]))) throw new ForbiddenError('Insufficient permissions');
}

export async function assertEntityExists(type: AdminEntityType, id: string): Promise<void> {
  const found = type === 'USER' ? await User.findByPk(id, { attributes: ['id'] }) : await Vendor.findByPk(id, { attributes: ['id'] });
  if (!found) throw new NotFoundError(type === 'USER' ? 'User' : 'Vendor');
}

/** The audit log names the entity by its model name, and the metadata key the activity timeline looks for. */
export function auditTarget(type: AdminEntityType, id: string) {
  return type === 'USER'
    ? { entityType: 'User', entityId: id, metadata: { userId: id } }
    : { entityType: 'Vendor', entityId: id, metadata: { vendorId: id } };
}

/** Writing a note or tags about someone: never about a Super Admin's account. */
export async function assertEntityWritable(type: AdminEntityType, id: string, transaction?: Transaction): Promise<void> {
  if (type === 'USER') await assertNotSuperAdmin(id, transaction);
}
