import { Vendor } from '@database/models/vendor.model';
import { User } from '@database/models/user.model';
import { Product } from '@database/models/product.model';
import { Role } from '@database/models/role.model';
import { sequelize } from '@database/models';
import { QueryTypes } from 'sequelize';
import { fromPaise } from '@modules/pricing/money';
import { sqlIstDay } from '@modules/pricing/istCalendar';
import {
  GMV_SUB_ORDER_SQL,
  sqlGmvPaise,
  sqlLineSubtotalPaise,
} from '@modules/pricing/frozenMoneySql';
import { queryOrderRates } from '@modules/reports/engine/orderRates';
import { platformAnalyticsWindow } from './platformAnalyticsWindow';
import { queryAnalyticsBreakdowns } from './analyticsBreakdowns';
import { queryAnalyticsQueueCounts } from './analyticsQueueCounts';
import {
  PRODUCT_STATUS,
  PAYMENT_STATUS,
  ROLES,
} from '@core/constants/statuses';

export type DashboardMetrics = {
  totalOrders: number;
  totalRevenue: number | null;
  totalVendors: number;
  totalCustomers: number;
  pendingApprovals: number;
};

export type PlatformAnalytics = Awaited<ReturnType<typeof queryAnalyticsQueueCounts>> & {
  gmv: number | null;
  paidGmv: number | null;
  aov: number | null;
  totalOrders: number;
  totalCustomers: number;
  totalVendors: number;
  cancellationRate: number;
  returnRate: number;
  ordersGrowthPct: number | null;
  revenueGrowthPct: number | null;
  /** `sharePercent` is the row's share of platform-wide revenue, not of the top 8. */
  topVendors: Array<{
    id: string;
    businessName: string;
    revenue: number;
    sharePercent: number;
  }>;
  topCategories: Array<{ id: string; name: string; revenue: number; sharePercent: number }>;
  trendRange: { from: string; to: string };
  orderVolume: Array<{ date: string; count: number; revenue: number | null }>;
  ordersByStatus: Array<{ status: string; count: number }>;
  paymentsByStatus: Array<{ status: string; count: number }>;
  ratingDistribution: Array<{ rating: number; count: number }>;
};

function pctChange(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return Number((((current - previous) / previous) * 100).toFixed(1));
}

/** Row share of the platform-wide total, computed in paise to avoid rupee drift. */
function sharePercent(rowPaise: unknown, totalPaise: unknown): number {
  const row = Number(rowPaise ?? 0);
  const total = Number(totalPaise ?? 0);
  if (total <= 0) return 0;
  return Number(((row / total) * 100).toFixed(1));
}

/**
 * Platform GMV, paid GMV, order count and AOV from the one GMV definition the
 * settlement reports use (see GMV_SUB_ORDER_SQL). `orderCount` is the orders that
 * contribute GMV — paid online orders and placed COD orders, never unpaid, failed
 * or cancelled ones — so the dashboard's order total, AOV and GMV describe the
 * same set of orders.
 */
async function queryGmvTotals(): Promise<{
  gmvPaise: number;
  paidGmvPaise: number;
  orderCount: number;
  aovPaise: number | null;
}> {
  const [row] = await sequelize.query<{
    gmvPaise: string;
    paidGmvPaise: string;
    orderCount: string;
  }>(
    `SELECT
       COALESCE(SUM(${sqlGmvPaise('s')}), 0)::bigint AS "gmvPaise",
       COALESCE(SUM(${sqlGmvPaise('s')}) FILTER (
         WHERE o."paymentStatus" = '${PAYMENT_STATUS.PAID}'
       ), 0)::bigint AS "paidGmvPaise",
       COUNT(DISTINCT o.id)::int AS "orderCount"
     FROM sub_orders s
     INNER JOIN orders o ON o.id = s."orderId"
     WHERE ${GMV_SUB_ORDER_SQL}`,
    { type: QueryTypes.SELECT },
  );
  const gmvPaise = Number(row?.gmvPaise ?? 0);
  const orderCount = Number(row?.orderCount ?? 0);
  return {
    gmvPaise,
    paidGmvPaise: Number(row?.paidGmvPaise ?? 0),
    orderCount,
    aovPaise: orderCount > 0 ? Math.round(gmvPaise / orderCount) : null,
  };
}

export const adminService = {
  async getDashboardMetrics(): Promise<DashboardMetrics> {
    const [totalVendors, totalCustomers, pendingApprovals, revenue] =
      await Promise.all([
        Vendor.count(),
        User.count({
          include: [{
            model: Role,
            as: 'role',
            where: { name: ROLES.CUSTOMER },
          }],
        }),
        Product.count({ where: { status: PRODUCT_STATUS.PENDING_APPROVAL } }),
        queryGmvTotals(),
      ]);

    return {
      totalOrders: revenue.orderCount,
      totalRevenue: fromPaise(revenue.gmvPaise),
      totalVendors,
      totalCustomers,
      pendingApprovals,
    };
  },

  async getPlatformAnalytics(): Promise<PlatformAnalytics> {
    const now = new Date();
    const { start, end, from, to } = platformAnalyticsWindow(now);
    const { start: growthStart } = platformAnalyticsWindow(now, 14);
    const { start: comparisonStart } = platformAnalyticsWindow(now, 28);
    const [
      gmvTotals,
      orderRates,
      totalVendors,
      totalCustomers,
      queueCounts,
      topVendorRows,
      topCategoryRows,
      orderVolumeRows,
      breakdowns,
      growthRows,
    ] = await Promise.all([
      queryGmvTotals(),
      queryOrderRates(),
      Vendor.count(),
      User.count({
        include: [{
          model: Role,
          as: 'role',
          where: { name: ROLES.CUSTOMER },
        }],
      }),
      queryAnalyticsQueueCounts(),
      // Ranked revenue reads the frozen sub-order snapshot, gated on the same
      // "which orders count" rule the settlement reports use. `sharePercent` is
      // computed here against the platform-wide total — never client-side, and
      // never against the truncated top-N.
      sequelize.query<{
        id: string;
        businessName: string;
        revenuePaise: string;
        totalPaise: string;
      }>(
        `WITH vendor_revenue AS (
           SELECT v.id, v."businessName",
                  COALESCE(SUM(g."gmvPaise"), 0)::bigint AS "revenuePaise"
           FROM vendors v
           LEFT JOIN (
             SELECT s."vendorId", ${sqlGmvPaise('s')} AS "gmvPaise"
             FROM sub_orders s
             INNER JOIN orders o ON o.id = s."orderId"
             WHERE ${GMV_SUB_ORDER_SQL}
           ) g ON g."vendorId" = v.id
           WHERE v."deletedAt" IS NULL
           GROUP BY v.id, v."businessName"
         )
         -- Share of the whole platform's GMV, including sales of vendors since deleted
         -- and the platform's own goods (the dashboard's GMV), not only listed vendors.
         SELECT id, "businessName", "revenuePaise",
                (SELECT COALESCE(SUM(${sqlGmvPaise('s')}), 0)
                 FROM sub_orders s
                 INNER JOIN orders o ON o.id = s."orderId"
                 WHERE ${GMV_SUB_ORDER_SQL})::bigint AS "totalPaise"
         FROM vendor_revenue
         WHERE "revenuePaise" > 0
         ORDER BY "revenuePaise" DESC, id
         LIMIT 8`,
        { type: QueryTypes.SELECT },
      ),
      sequelize.query<{ id: string; name: string; revenuePaise: string; totalPaise: string }>(
        // By the category each line was sold under (frozen on the line; older lines: the
        // product's current one), as a share of all lines' GMV.
        `WITH line_gmv AS (
           SELECT COALESCE(oi."categoryId", p."categoryId") AS "categoryId",
                  ${sqlLineSubtotalPaise('oi')} AS "gmvPaise"
           FROM order_items oi
           JOIN sub_orders s ON s.id = oi."subOrderId"
           JOIN orders o ON o.id = s."orderId"
           LEFT JOIN product_variants pv ON pv.id = oi."variantId"
           LEFT JOIN products p ON p.id = pv."productId"
           WHERE oi."deletedAt" IS NULL
             AND ${GMV_SUB_ORDER_SQL}
         ),
         category_revenue AS (
           SELECT c.id, c.name, COALESCE(SUM(l."gmvPaise"), 0)::bigint AS "revenuePaise"
           FROM categories c
           JOIN line_gmv l ON l."categoryId" = c.id
           WHERE c."deletedAt" IS NULL
           GROUP BY c.id, c.name
         )
         SELECT id, name, "revenuePaise",
                (SELECT COALESCE(SUM("gmvPaise"), 0) FROM line_gmv)::bigint AS "totalPaise"
         FROM category_revenue
         WHERE "revenuePaise" > 0
         ORDER BY "revenuePaise" DESC, id
         LIMIT 8`,
        { type: QueryTypes.SELECT },
      ),
      sequelize.query<{ date: string; count: string; revenuePaise: string }>(
        `SELECT to_char(${sqlIstDay('o."createdAt"')}, 'YYYY-MM-DD') AS date,
                COUNT(DISTINCT o.id)::int AS count,
                COALESCE(SUM(${sqlGmvPaise('s')}), 0)::bigint AS "revenuePaise"
         FROM sub_orders s
         INNER JOIN orders o ON o.id = s."orderId"
         WHERE o."createdAt" >= :start AND o."createdAt" < :end
           AND ${GMV_SUB_ORDER_SQL}
         GROUP BY ${sqlIstDay('o."createdAt"')}
         ORDER BY ${sqlIstDay('o."createdAt"')} ASC`,
        { replacements: { start, end }, type: QueryTypes.SELECT },
      ),
      queryAnalyticsBreakdowns(),
      sequelize.query<{
        ordersCurrent: string;
        ordersPrevious: string;
        revenueCurrentPaise: string;
        revenuePreviousPaise: string;
      }>(
        // Compare adjacent 14-day periods using the GMV order definition.
        `SELECT
           COUNT(DISTINCT o.id) FILTER (
             WHERE o."createdAt" >= :growthStart
           )::int AS "ordersCurrent",
           COUNT(DISTINCT o.id) FILTER (
             WHERE o."createdAt" < :growthStart
           )::int AS "ordersPrevious",
           COALESCE(SUM(${sqlGmvPaise('s')}) FILTER (
             WHERE o."createdAt" >= :growthStart
           ), 0)::bigint AS "revenueCurrentPaise",
           COALESCE(SUM(${sqlGmvPaise('s')}) FILTER (
             WHERE o."createdAt" < :growthStart
           ), 0)::bigint AS "revenuePreviousPaise"
         FROM sub_orders s
         INNER JOIN orders o ON o.id = s."orderId"
         WHERE o."createdAt" >= :comparisonStart AND o."createdAt" < :end
           AND ${GMV_SUB_ORDER_SQL}`,
        { replacements: { growthStart, comparisonStart, end }, type: QueryTypes.SELECT },
      ),
    ]);
    const growth = growthRows[0];
    return {
      gmv: fromPaise(gmvTotals.gmvPaise),
      paidGmv: fromPaise(gmvTotals.paidGmvPaise),
      aov: gmvTotals.aovPaise == null ? 0 : fromPaise(gmvTotals.aovPaise),
      totalOrders: gmvTotals.orderCount,
      totalCustomers: Number(totalCustomers ?? 0),
      totalVendors: Number(totalVendors ?? 0),
      // These rates use placed parts for cancellations and delivered parts for returns.
      cancellationRate: orderRates.cancellationRate,
      returnRate: orderRates.returnRate,
      ...queueCounts,
      ordersGrowthPct: pctChange(
        Number(growth?.ordersCurrent ?? 0),
        Number(growth?.ordersPrevious ?? 0),
      ),
      revenueGrowthPct: pctChange(
        Number(growth?.revenueCurrentPaise ?? 0),
        Number(growth?.revenuePreviousPaise ?? 0),
      ),
      topVendors: topVendorRows.map((row) => ({
        id: row.id,
        businessName: row.businessName,
        revenue: fromPaise(Number(row.revenuePaise ?? 0)),
        sharePercent: sharePercent(row.revenuePaise, row.totalPaise),
      })),
      topCategories: topCategoryRows.map((row) => ({
        id: row.id,
        name: row.name,
        revenue: fromPaise(Number(row.revenuePaise ?? 0)),
        sharePercent: sharePercent(row.revenuePaise, row.totalPaise),
      })),
      trendRange: { from, to },
      orderVolume: orderVolumeRows.map((row) => ({
        date: row.date,
        count: Number(row.count ?? 0),
        revenue: fromPaise(Number(row.revenuePaise ?? 0)),
      })),
      ...breakdowns,
    };
  },
};
