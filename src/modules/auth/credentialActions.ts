import { stageCreationIntent } from '@modules/notifications/creationIntents';
import bcrypt from 'bcrypt';
import { sequelize } from '@database/models';
import { User } from '@database/models/user.model';
import { Role } from '@database/models/role.model';
import { ValidationError, NotFoundError } from '@core/errors';
import { newPassword } from '@core/validation/creationFields';
import { authRepository } from './auth.repository';
import { assertResetTokenCurrent, readPasswordResetToken } from './passwordResetToken';
import { invalidateBlockedUserCache } from '@middleware/auth.middleware';
import type { Transaction } from 'sequelize';

export async function rotateCredentialAction(user: User, transaction?: Transaction, setupOnly = false) {
  const rotate = async (t: Transaction) => {
    const current = await User.findByPk(user.id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!current || current.status !== 'ACTIVE') throw new ValidationError('Account is unavailable');
    if (setupOnly && (current.passwordHash || current.googleId))
      throw new ValidationError('Account onboarding changed; refresh its details before resending');
    await current.update({ credentialVersion: (current.credentialVersion ?? 0) + 1, inviteRevokedAt: null }, { transaction: t });
    return current;
  };
  return transaction ? rotate(transaction) : sequelize.transaction(rotate);
}

async function storeCredential(user: User, hash: string, transaction: Transaction) {
  await user.update(
    {
      passwordHash: hash,
      mustChangePassword: false,
      inviteRevokedAt: null,
      credentialVersion: (user.credentialVersion ?? 0) + 1,
      sessionVersion: (user.sessionVersion ?? 0) + 1,
    },
    { transaction },
  );
  await authRepository.deleteRefreshTokensByUser(user.id, { transaction });
  await stageCreationIntent(user, 'passwordChanged', transaction);
  transaction.afterCommit(() => invalidateBlockedUserCache(user.id));
}

export async function resetCredential(token: string, password: string) {
  const parsed = newPassword.safeParse(password);
  if (!parsed.success) throw new ValidationError({ newPassword: [parsed.error.issues[0]!.message] });
  const { userId, fingerprint, action } = readPasswordResetToken(token);
  const hash = await bcrypt.hash(password, 12);
  return sequelize.transaction(async (transaction) => {
    const user = await User.findByPk(userId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!user || user.status !== 'ACTIVE') throw new ValidationError('Account is unavailable');
    assertResetTokenCurrent(fingerprint, user.passwordHash, user.inviteRevokedAt, user.credentialVersion ?? 0);
    if (action === 'setup' && (user.passwordHash || user.googleId)) throw new ValidationError('Account setup has already completed');
    const shouldVerifyEmail = !user.emailVerified;
    await storeCredential(user, hash, transaction);
    if (shouldVerifyEmail) {
      await user.update({ emailVerified: true }, { transaction });
      await stageCreationIntent(user, 'welcome', transaction);
    }
    return { user, shouldVerifyEmail };
  });
}

export async function changeCredential(userId: string, currentPassword: string, password: string) {
  const parsed = newPassword.safeParse(password);
  if (!parsed.success) throw new ValidationError({ newPassword: [parsed.error.issues[0]!.message] });
  if (currentPassword === password) throw new ValidationError({ newPassword: ['Choose a different password from your current one'] });
  const hash = await bcrypt.hash(password, 12);
  return sequelize.transaction(async (transaction) => {
    const user = await User.findByPk(userId, {
      include: [{ model: Role, as: 'role' }],
      transaction,
      lock: { level: transaction.LOCK.UPDATE, of: User },
    });
    if (!user) throw new NotFoundError('User');
    if (user.status !== 'ACTIVE') throw new ValidationError('Account is unavailable');
    if (!user.passwordHash || !(await bcrypt.compare(currentPassword, user.passwordHash)))
      throw new ValidationError({ currentPassword: ['Current password is incorrect'] });
    await storeCredential(user, hash, transaction);
    return user;
  });
}
