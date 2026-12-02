import { extractS3KeyFromUrl } from '@config/s3';
import { parseS3Key } from '@core/s3';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { Product } from '@database/models/product.model';
import { draftOwner } from '@modules/uploads/uploadAuthorization';
import { mediaStorage } from './productMediaRules';
import type { ProductActor } from './productChangePolicy';

/** Attaching a public URL does not grant ownership of the upload behind it. */
export async function assertProductMediaOwnership(
  urls: Array<string | null | undefined>,
  actor: Pick<ProductActor, 'id' | 'vendorId' | 'canManage'>,
): Promise<void> {
  if (!mediaStorage.configured() || actor.canManage) return;
  for (const url of urls.filter((value): value is string => Boolean(value))) {
    const key = extractS3KeyFromUrl(url);
    const upload = key ? parseS3Key(key) : null;
    if (!upload || upload.entityType !== 'products') throw new ForbiddenError(ERROR_MESSAGES.UPLOAD_FORBIDDEN);
    const owner = await Product.findByPk(upload.entityId, { attributes: ['vendorId'], paranoid: false });
    if (owner && actor.vendorId && owner.vendorId === actor.vendorId) continue;
    if (!owner && (await draftOwner('products', upload.entityId)) === actor.id) continue;
    throw new ForbiddenError(ERROR_MESSAGES.UPLOAD_FORBIDDEN);
  }
}
