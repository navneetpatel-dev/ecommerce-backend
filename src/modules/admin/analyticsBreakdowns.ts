import { QueryTypes } from 'sequelize';
import { REVIEW_STATUS } from '@core/constants/statuses';
import { sequelize } from '@database/models';

export type AnalyticsBreakdownFilters = {
  from?: Date;
  to?: Date;
  vendorId?: string | null;
  categoryId?: string | null;
  orderStatus?: string | null;
  paymentMethod?: string | null;
};

export async function queryAnalyticsBreakdowns(filters?: AnalyticsBreakdownFilters) {
  const hasRange = Boolean(filters?.from && filters?.to);
  const replacements: Record<string, unknown> = {
    ...(hasRange ? { from: filters!.from, to: filters!.to } : {}),
    ...(filters?.vendorId ? { vendorId: filters.vendorId } : {}),
    ...(filters?.categoryId ? { categoryId: filters.categoryId } : {}),
    ...(filters?.orderStatus ? { orderStatus: filters.orderStatus } : {}),
    ...(filters?.paymentMethod ? { paymentMethod: filters.paymentMethod } : {}),
  };
  const options = { type: QueryTypes.SELECT, replacements } as const;

  const hasSubOrderScope = Boolean(filters?.vendorId || filters?.categoryId || filters?.orderStatus);
  const orderDateFilter = hasRange ? 'AND o."createdAt" BETWEEN :from AND :to' : '';
  const paymentMethodFilter = filters?.paymentMethod ? 'AND o."paymentMethod" = :paymentMethod' : '';

  const categoryJoin = filters?.categoryId
    ? `INNER JOIN order_items oi ON oi."subOrderId" = s.id AND oi."deletedAt" IS NULL
       LEFT JOIN product_variants pv ON pv.id = oi."variantId"
       LEFT JOIN products p ON p.id = pv."productId"`
    : '';
  const subOrderFilters = `
    ${filters?.orderStatus ? 'AND s.status = :orderStatus' : ''}
    ${filters?.categoryId ? 'AND COALESCE(oi."categoryId", p."categoryId") = :categoryId' : ''}`;
  const vendorOrderJoin = filters?.vendorId
    ? `INNER JOIN sub_orders s ON s."orderId" = o.id AND s."deletedAt" IS NULL
         AND s."vendorId" = :vendorId
       ${categoryJoin}`
    : '';
  const scopedOrderCheck = filters?.vendorId
    ? subOrderFilters
    : hasSubOrderScope
      ? `AND EXISTS (
           SELECT 1 FROM sub_orders s
           ${categoryJoin}
           WHERE s."orderId" = o.id AND s."deletedAt" IS NULL ${subOrderFilters}
         )`
      : '';
  // A vendor can fulfill its part while the parent checkout is still awaiting
  // other stores. Use that part's status, and count each checkout payment once.
  const orderStatus = filters?.vendorId ? 's.status' : 'o.status';
  const breakdownCount = filters?.vendorId
    ? `CASE WHEN GROUPING(${orderStatus}) = 0 THEN COUNT(DISTINCT s.id) ELSE COUNT(DISTINCT o.id) END`
    : 'COUNT(*)';

  const reviewDateFilter = hasRange ? 'AND r."createdAt" BETWEEN :from AND :to' : '';
  const reviewNeedsProduct = Boolean(filters?.vendorId || filters?.categoryId);
  const reviewProductJoin = reviewNeedsProduct
    ? 'INNER JOIN products p ON p.id = r."productId" AND p."deletedAt" IS NULL'
    : '';
  const reviewVendorFilter = filters?.vendorId ? 'AND p."vendorId" = :vendorId' : '';
  const reviewCategoryFilter = filters?.categoryId ? 'AND p."categoryId" = :categoryId' : '';

  const [checkoutRows, ratingRows] = await Promise.all([
    sequelize.query<{ grouping: number; status: string; count: number }>(`
      SELECT GROUPING(${orderStatus}) AS grouping,
             CASE WHEN GROUPING(${orderStatus}) = 0 THEN ${orderStatus}::text ELSE o."paymentStatus"::text END AS status,
             (${breakdownCount})::int AS count
      FROM orders o
      ${vendorOrderJoin}
      WHERE o."deletedAt" IS NULL ${orderDateFilter} ${paymentMethodFilter} ${scopedOrderCheck}
      GROUP BY GROUPING SETS ((${orderStatus}), (o."paymentStatus"))
      ORDER BY grouping, count DESC, status
    `, options),
    sequelize.query<{ rating: number; count: number }>(`
      SELECT r.rating::int AS rating, COUNT(*)::int AS count
      FROM reviews r
      ${reviewProductJoin}
      WHERE r."deletedAt" IS NULL AND r.status = '${REVIEW_STATUS.APPROVED}'
        ${reviewDateFilter} ${reviewVendorFilter} ${reviewCategoryFilter}
      GROUP BY r.rating
    `, options),
  ]);
  const ratingMap = new Map(ratingRows.map(({ rating, count }) => [rating, count]));
  const ordersByStatus: Array<{ status: string; count: number }> = [];
  const paymentsByStatus: typeof ordersByStatus = [];
  for (const { grouping, status, count } of checkoutRows) {
    (grouping === 0 ? ordersByStatus : paymentsByStatus).push({ status, count });
  }
  return {
    ordersByStatus,
    paymentsByStatus,
    ratingDistribution: [1, 2, 3, 4, 5].map(rating => ({ rating, count: ratingMap.get(rating) ?? 0 })),
  };
}
