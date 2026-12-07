import { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { NotFoundError } from '@core/errors';
import { listAudit } from '@modules/audit/audit.service';

/** One user's or store's history, newest first. 404 when that person or store does not exist. */
export async function listEntityActivity(kind: 'USER' | 'VENDOR', id: string, query: { page: number; limit: number }) {
  if (kind === 'VENDOR') {
    if (!(await Vendor.findByPk(id, { attributes: ['id'], paranoid: false }))) throw new NotFoundError('Vendor');
    return listAudit(query, { vendorId: id });
  }
  if (!(await User.findByPk(id, { attributes: ['id'], paranoid: false }))) throw new NotFoundError('User');
  return listAudit(query, { userId: id });
}
