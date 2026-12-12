import { User } from '@database/models/user.model';
import { invalidateBlockedUserCache } from '@middleware/auth.middleware';

/**
 * Drops what the API remembers about a vendor's logins after their standing changes, and returns the store's
 * owner (its first login, as `findVendorOwnerUserId` defines it) from that same read, so telling the owner
 * costs no second query (one per store in a bulk suspend).
 */
export async function forgetStandingAndFindOwner(vendorId: string): Promise<string | null> {
  const people = await User.findAll({ where: { vendorId }, attributes: ['id'], order: [['createdAt', 'ASC']] });
  for (const user of people) invalidateBlockedUserCache(user.id);
  return people[0]?.id ?? null;
}
