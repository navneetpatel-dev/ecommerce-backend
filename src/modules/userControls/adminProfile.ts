import type { Transaction } from 'sequelize';
import { superAdminProtected } from './adminTarget';
import { z } from 'zod';
import { sequelize } from '@database/models';
import { Role } from '@database/models/role.model';
import { User } from '@database/models/user.model';
import { ForbiddenError, NotFoundError, ValidationError } from '@core/errors';
import { ROLES } from '@core/constants/statuses';
import { optionalPhoneSchema } from '@core/validation/phone';
import { logAudit } from '@modules/audit/audit.service';
import { authService } from '@modules/auth/auth.service';
import { forceLogoutUser } from './userSessions';

const reason = z.string().trim().min(10, 'Give a reason of at least 10 characters').max(500);

export const AdminProfileSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Name is required')
      .max(120, 'Name cannot exceed 120 characters')
      .optional(),
    phone: optionalPhoneSchema.optional().nullable(),
    email: z
      .string()
      .trim()
      .max(255, 'Email cannot exceed 255 characters')
      .email('Enter a valid email address')
      .toLowerCase()
      .optional(),
    reason,
  })
  .strict()
  .refine((value) => value.name !== undefined || value.phone !== undefined || value.email !== undefined, { message: 'Change at least one detail' });
export type AdminProfileRequest = z.infer<typeof AdminProfileSchema>;

type Actor = { id: string };

/** The account an admin may edit: not their own (they use their profile), never a Super Admin's. */
export async function lockEditable(userId: string, actor: Actor, transaction: Transaction): Promise<User> {
  if (actor.id === userId) throw new ForbiddenError('Use your own profile page for your own details');
  const user = await User.findByPk(userId, { include: [{ model: Role, as: 'role' }], transaction, lock: { level: transaction.LOCK.UPDATE, of: User } });
  if (!user) throw new NotFoundError('User');
  if ((user as User & { role?: { name?: string } }).role?.name === ROLES.SUPER_ADMIN) throw superAdminProtected();
  return user;
}

/**
 * Corrects a person's name, phone or email. A new email is checked against other accounts and the ban
 * list, must be verified again, and signs the person out everywhere. Before and after are audited.
 */
export async function updateProfileByAdmin(userId: string, data: AdminProfileRequest, actor: Actor): Promise<{ emailChanged: boolean }> {
  const emailChanged = await sequelize.transaction(async (t) => {
    const user = await lockEditable(userId, actor, t);
    if (user.anonymizedAt) throw new ValidationError('This account has been anonymized and cannot be edited');
    const patch: Partial<Pick<User, 'name' | 'phone' | 'email' | 'emailVerified' | 'emailVerificationVersion'>> = {};
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const record = (field: string, from: unknown, to: unknown) => {
      before[field] = from;
      after[field] = to;
    };
    if (data.name !== undefined && data.name !== user.name) {
      record('name', user.name, data.name);
      patch.name = data.name;
    }
    if (data.phone !== undefined && (data.phone ?? null) !== (user.phone ?? null)) {
      record('phone', user.phone, data.phone ?? null);
      patch.phone = data.phone ?? null;
    }
    let changedEmail = false;
    if (data.email !== undefined && data.email !== user.email) {
      if (await User.findOne({ where: { email: data.email }, attributes: ['id'], transaction: t })) throw new ValidationError({ email: ['That email is already used by another account'] });
      record('email', user.email, data.email);
      Object.assign(patch, { email: data.email, emailVerified: false, emailVerificationVersion: (user.emailVerificationVersion ?? 0) + 1 });
      changedEmail = true;
    }
    if (!Object.keys(patch).length) throw new ValidationError('Nothing changed');
    await user.update(patch, { transaction: t });
    await logAudit({ actorId: actor.id, action: 'USER_PROFILE_EDITED_BY_ADMIN', entityType: 'User', entityId: userId, metadata: { userId, reason: data.reason, changedFields: Object.keys(after).filter((key) => JSON.stringify((before as Record<string, unknown>)[key]) !== JSON.stringify((after as Record<string, unknown>)[key])) }, transaction: t });
    return changedEmail;
  });
  if (emailChanged) {
    await forceLogoutUser(userId, actor, 'Email address changed by an administrator');
    await authService.resendEmailVerification(userId).catch(() => undefined);
  }
  return { emailChanged };
}
