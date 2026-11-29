import { User } from '@database/models/user.model';
import { invalidateBlockedUserCache } from '@middleware/auth.middleware';

/** Drops what the API remembers about a vendor's logins, after their standing changes. */
export async function forgetCachedStanding(vendorId: string): Promise<void> {
  for (const user of await User.findAll({ where: { vendorId }, attributes: ['id'] })) invalidateBlockedUserCache(user.id);
}
