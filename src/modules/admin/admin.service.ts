import { Vendor } from '@database/models/vendor.model';
import { User } from '@database/models/user.model';
import { Product } from '@database/models/product.model';
import { Role } from '@database/models/role.model';
import { sequelize } from '@database/models';
import { QueryTypes } from 'sequelize';
import { fromPaise } from '@modules/pricing/money';
import { istDateString } from '@modules/pricing/istCalendar';
import {
  GMV_SUB_ORDER_SQL,
  sqlLineSubtotalPaise,
} from '@modules/pricing/frozenMoneySql';
import { groupAnalyticsTrendByMonth } from '@modules/reports/engine/monthlyAnalyticsTrend';
import { queryOrderRates } from '@modules/reports/engine/orderRates';
import { platformAnalyticsWindow } from './platformAnalyticsWindow';
import { queryAnalyticsBreakdowns } from './analyticsBreakdowns';
import { queryAnalyticsCatalogInsights } from './analyticsCatalogInsights';
import { queryAnalyticsQueueCounts } from './analyticsQueueCounts';
import {
  buildPlatformGmvScope,
  queryAnalyticsDailyTrend,
  queryGmvTotals,
  type PlatformAnalyticsFilters,
} from './platformAnalyticsScope';
import {
  PRODUCT_STATUS,
  ROLES,
} from '@core/constants/statuses';

export type { PlatformAnalyticsFilters };

export type DashboardMetrics = {
  totalOrders: number;
  totalRevenue: number | null;
  totalVendors: number;
  totalCustomers: number;
  pendingApprovals: number;
};

export type PlatformAnalytics = Awaited<ReturnType<typeof queryAnalyticsQueueCounts>>
  & Awaited<ReturnType<typeof queryAnalyticsCatalogInsights>> & {
  gmv: number | null;
  paidGmv: number | null;
  aov: number | null;
  totalOrders: number;
  totalCustomers: number;
  totalVendors: number;
  placedOrders: number;
  returnCount: number;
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
  monthlyOrderVolume: PlatformAnalytics['orderVolume'];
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

  async getPlatformAnalytics(filters?: PlatformAnalyticsFilters): Promise<PlatformAnalytics> {
    const now = new Date();
    const defaultWindow = platformAnalyticsWindow(now);
    const hasCustomRange = Boolean(filters?.from && filters?.to);
    const start = hasCustomRange ? filters!.from! : defaultWindow.start;
    // Exclusive upper bound for `< :end` queries; `inclusiveReportTo` ends at .999ms.
    const end = hasCustomRange ? new Date(filters!.to!.getTime() + 1) : defaultWindow.end;
    const from = hasCustomRange ? istDateString(filters!.from!) : defaultWindow.from;
    const to = hasCustomRange ? istDateString(filters!.to!) : defaultWindow.to;

    const spanMs = end.getTime() - start.getTime();
    const growthStart = hasCustomRange ? start : platformAnalyticsWindow(now, 14).start;
    const comparisonStart = hasCustomRange
      ? new Date(start.getTime() - spanMs)
      : platformAnalyticsWindow(now, 28).start;

    const filterRange = hasCustomRange
      ? { from: filters!.from!, to: filters!.to! }
      : undefined;
    const gmvRange = hasCustomRange ? { start, end } : undefined;
    const totalsScope = buildPlatformGmvScope(filters, gmvRange);
    const growthScope = buildPlatformGmvScope(filters, { start: comparisonStart, end });

    const [
      gmvTotals,
      orderRates,
      totalVendors,
      platformCustomers,
      queueCounts,
      topVendorRows,
      topCategoryRows,
      orderVolumeRows,
      breakdowns,
      growthRows,
      catalogInsights,
    ] = await Promise.all([
      queryGmvTotals(filters, gmvRange),
      queryOrderRates({
        ...(filterRange ?? {}),
        vendorId: filters?.vendorId,
        categoryId: filters?.categoryId,
        orderStatus: filters?.orderStatus,
        paymentMethod: filters?.paymentMethod,
      }),
      filters?.vendorId
        ? Vendor.count({ where: { id: filters.vendorId } })
        : Vendor.count(),
      filterRange || filters?.vendorId || filters?.categoryId || filters?.paymentMethod || filters?.orderStatus
        ? undefined
        : User.count({ include: [{ model: Role, as: 'role', where: { name: ROLES.CUSTOMER } }] }),
      queryAnalyticsQueueCounts(filters?.vendorId),
      sequelize.query<{
        id: string;
        businessName: string;
        revenuePaise: string;
        totalPaise: string;
      }>(
        `WITH vendor_revenue AS (
           SELECT s."vendorId", SUM(${totalsScope.gmvExpr})::bigint AS "revenuePaise"
           FROM sub_orders s
           INNER JOIN orders o ON o.id = s."orderId"
           ${totalsScope.categoryJoin}
           WHERE ${totalsScope.whereSql}
           GROUP BY s."vendorId"
         ), totals AS (
           SELECT "vendorId", "revenuePaise",
                  (SUM("revenuePaise") OVER ())::bigint AS "totalPaise"
           FROM vendor_revenue
         )
         SELECT v.id, v."businessName", totals."revenuePaise", totals."totalPaise"
         FROM totals
         INNER JOIN vendors v ON v.id = totals."vendorId" AND v."deletedAt" IS NULL
         WHERE totals."revenuePaise" > 0
         ORDER BY totals."revenuePaise" DESC, v.id
         LIMIT 8`,
        { replacements: totalsScope.replacements, type: QueryTypes.SELECT },
      ),
      sequelize.query<{ id: string; name: string; revenuePaise: string; totalPaise: string }>(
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
             ${gmvRange ? 'AND o."createdAt" >= :start AND o."createdAt" < :end' : ''}
             ${filters?.vendorId ? 'AND s."vendorId" = :vendorId' : ''}
             ${filters?.orderStatus ? 'AND s.status = :orderStatus' : ''}
             ${filters?.paymentMethod ? 'AND o."paymentMethod" = :paymentMethod' : ''}
             ${filters?.categoryId ? 'AND COALESCE(oi."categoryId", p."categoryId") = :categoryId' : ''}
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
        { replacements: totalsScope.replacements, type: QueryTypes.SELECT },
      ),
      queryAnalyticsDailyTrend(filters, { start, end }),
      queryAnalyticsBreakdowns({
        ...(filterRange ?? {}),
        vendorId: filters?.vendorId,
        categoryId: filters?.categoryId,
        orderStatus: filters?.orderStatus,
        paymentMethod: filters?.paymentMethod,
      }),
      sequelize.query<{
        ordersCurrent: string;
        ordersPrevious: string;
        revenueCurrentPaise: string;
        revenuePreviousPaise: string;
      }>(
        `SELECT
           COUNT(DISTINCT o.id) FILTER (
             WHERE o."createdAt" >= :growthStart
           )::int AS "ordersCurrent",
           COUNT(DISTINCT o.id) FILTER (
             WHERE o."createdAt" < :growthStart
           )::int AS "ordersPrevious",
           COALESCE(SUM(${growthScope.gmvExpr}) FILTER (
             WHERE o."createdAt" >= :growthStart
           ), 0)::bigint AS "revenueCurrentPaise",
           COALESCE(SUM(${growthScope.gmvExpr}) FILTER (
             WHERE o."createdAt" < :growthStart
           ), 0)::bigint AS "revenuePreviousPaise"
         FROM sub_orders s
         INNER JOIN orders o ON o.id = s."orderId"
         ${growthScope.categoryJoin}
         WHERE ${growthScope.whereSql}`,
        {
          replacements: { ...growthScope.replacements, growthStart },
          type: QueryTypes.SELECT,
        },
      ),
      queryAnalyticsCatalogInsights(filters, { start, end }),
    ]);
    const growth = growthRows[0];
    return {
      gmv: fromPaise(gmvTotals.gmvPaise),
      paidGmv: fromPaise(gmvTotals.paidGmvPaise),
      aov: gmvTotals.aovPaise == null ? 0 : fromPaise(gmvTotals.aovPaise),
      totalOrders: gmvTotals.orderCount,
      totalCustomers: Number(platformCustomers ?? orderRates.customerCount),
      totalVendors: Number(totalVendors ?? 0),
      placedOrders: orderRates.placedOrders,
      returnCount: orderRates.returnCount,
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
      monthlyOrderVolume: groupAnalyticsTrendByMonth(orderVolumeRows).map((row) => ({
        date: row.date,
        count: row.count,
        revenue: fromPaise(row.revenuePaise),
      })),
      ...breakdowns,
      ...catalogInsights,
    };
  },
};
