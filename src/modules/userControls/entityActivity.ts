import { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { NotFoundError } from '@core/errors';
import { listAudit } from '@modules/audit/audit.service';
import { withActivityDetails } from '@modules/audit/activityDetails';

/** One user's or store's history, newest first. 404 when that person or store does not exist. */
export async function listEntityActivity(kind: 'USER' | 'VENDOR', id: string, query: { page: number; limit: number }) {
  const model = kind === 'VENDOR' ? Vendor : User;
  const found = await (model as typeof User).findByPk(id, { attributes: ['id'], paranoid: false });
  if (!found) throw new NotFoundError(kind === 'VENDOR' ? 'Vendor' : 'User');
  const result = await listAudit(query, kind === 'VENDOR' ? { vendorId: id } : { userId: id });
  return { ...result, logs: await withActivityDetails(result.logs) };
}
