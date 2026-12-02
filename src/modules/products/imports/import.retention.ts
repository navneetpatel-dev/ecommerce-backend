import { QueryTypes } from 'sequelize';
import { sequelize } from '@config/db';
/** Saved uploads can be resumed for 30 days; committed and ordered media use the ordinary references. */
export async function retainedImportImageUrls(): Promise<string[]> {
  const rows = await sequelize.query<{ url: string }>(
    `SELECT DISTINCT asset->>'url' AS url FROM product_import_sessions, jsonb_array_elements(data->'assets') AS asset WHERE status IN ('QUEUED','RUNNING') OR "updatedAt" > NOW() - INTERVAL '30 days'`,
    { type: QueryTypes.SELECT },
  );
  return rows.map((row) => row.url);
}
