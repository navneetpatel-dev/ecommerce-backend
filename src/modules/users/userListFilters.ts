import { Op } from 'sequelize';
import { carriesTag } from '@modules/adminTags/tagFilter';

/** The Super Admin's extra narrowing of the customer list. */
export type UserListExtras = { tag?: string; restricted?: boolean; lastLoginFrom?: Date; lastLoginTo?: Date };

/** Where-clause parts, ANDed with the list's other filters. */
export function extraUserConditions(extras: UserListExtras): unknown[] {
  const parts: unknown[] = [];
  if (extras.tag) parts.push(carriesTag('USER', 'User', extras.tag));
  if (extras.restricted !== undefined) parts.push({ restrictedAt: extras.restricted ? { [Op.ne]: null } : null });
  if (extras.lastLoginFrom || extras.lastLoginTo) {
    parts.push({ lastLoginAt: { ...(extras.lastLoginFrom ? { [Op.gte]: extras.lastLoginFrom } : {}), ...(extras.lastLoginTo ? { [Op.lte]: extras.lastLoginTo } : {}) } });
  }
  return parts;
}
