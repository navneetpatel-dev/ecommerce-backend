import { User } from '@database/models/user.model';
import { NotFoundError } from '@core/errors/NotFoundError';
import type { Transaction } from 'sequelize';
export async function lockAddressOwner(userId: string, transaction: Transaction) {
  const user = await User.findByPk(userId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!user) throw new NotFoundError('User');
  return user;
}
