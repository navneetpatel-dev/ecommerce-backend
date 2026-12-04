import { QueryTypes } from 'sequelize';
import { sequelize } from '@config/db';

/** Pictures of products that have been ordered, deleted rows included. */
const ORDERED = `EXISTS (
  SELECT 1 FROM order_items oi INNER JOIN product_variants pv ON pv.id = oi."variantId" WHERE pv."productId" = :productId
)`;

export async function hasBeenOrdered(productId: string): Promise<boolean> {
  const [row] = await sequelize.query<{ ordered: boolean }>(`SELECT ${ORDERED} AS ordered`, {
    replacements: { productId },
    type: QueryTypes.SELECT,
  });
  return Boolean(row?.ordered);
}

/** Every picture the storage clean-up must keep for the sake of orders, whatever became of its product. */
export async function orderedProductImageUrls(): Promise<string[]> {
  const rows = await sequelize.query<{ url: string }>(
    `SELECT pi.url FROM product_images pi WHERE ${ORDERED.replace(':productId', 'pi."productId"')}
     UNION SELECT "catalogSnapshot"->>'imageUrl' FROM order_items WHERE "catalogSnapshot"->>'imageUrl' IS NOT NULL`,
    { type: QueryTypes.SELECT },
  );
  return rows.map((row) => row.url);
}
