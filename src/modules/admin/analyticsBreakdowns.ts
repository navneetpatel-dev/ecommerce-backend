import { QueryTypes } from 'sequelize';
import { REVIEW_STATUS } from '@core/constants/statuses';
import { sequelize } from '@database/models';

export async function queryAnalyticsBreakdowns(range?: { from: Date; to: Date }) {
  const dateFilter = range ? 'AND "createdAt" BETWEEN :from AND :to' : '';
  const options = { type: QueryTypes.SELECT, replacements: range } as const;
  const [orderRows, paymentRows, ratingRows] = await Promise.all([
    sequelize.query<{ status: string; count: number }>(`
      SELECT status, COUNT(*)::int AS count
      FROM orders WHERE "deletedAt" IS NULL ${dateFilter}
      GROUP BY status ORDER BY count DESC, status
    `, options),
    sequelize.query<{ status: string; count: number }>(`
      SELECT "paymentStatus" AS status, COUNT(*)::int AS count
      FROM orders WHERE "deletedAt" IS NULL ${dateFilter}
      GROUP BY "paymentStatus" ORDER BY count DESC, status
    `, options),
    sequelize.query<{ rating: number; count: number }>(`
      SELECT rating::int AS rating, COUNT(*)::int AS count
      FROM reviews WHERE "deletedAt" IS NULL AND status = '${REVIEW_STATUS.APPROVED}' ${dateFilter}
      GROUP BY rating
    `, options),
  ]);
  const ratingMap = new Map(ratingRows.map(({ rating, count }) => [rating, count]));
  return {
    ordersByStatus: orderRows,
    paymentsByStatus: paymentRows,
    ratingDistribution: [1, 2, 3, 4, 5].map(rating => ({ rating, count: ratingMap.get(rating) ?? 0 })),
  };
}
