import { randomUUID } from 'node:crypto';
import { publicObjectUrl } from '@config/s3';
import { buildS3Key } from '@core/s3';
import { rows } from '../../../testHelpers/catalogFixtures';

/** Model the draft claim made by the upload service without writing to a real bucket. */
export async function importImages(userId: string, entityId: string = randomUUID()) {
  await rows(
    `INSERT INTO upload_drafts ("entityType", "entityId", "userId")
     VALUES ('products', :entityId, :userId) RETURNING "entityId"`,
    { entityId, userId },
  );
  return ['front.jpg', 'red.jpg'].map((filename) => ({
    filename,
    url: publicObjectUrl(buildS3Key('products', entityId, 'images', filename)),
  }));
}
