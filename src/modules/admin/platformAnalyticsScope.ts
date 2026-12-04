import { QueryTypes } from 'sequelize';
import { PAYMENT_STATUS } from '@core/constants/statuses';
import { sqlIstDay } from '@modules/pricing/istCalendar';
import { sequelize } from '@database/models';
import {
  GMV_SUB_ORDER_SQL,
  sqlGmvPaise,
  sqlLineSubtotalPaise,
} from '@modules/pricing/frozenMoneySql';

export type PlatformAnalyticsFilters = {
  from?: Date;
  to?: Date;
  vendorId?: string;
  categoryId?: string;
  orderStatus?: string;
  paymentMethod?: string;
  sortBy?: 'revenue' | 'units';
};

/**
 * Shared parameterized WHERE/JOIN builder for admin platform analytics queries.
 * Uses `order_items` only when `categoryId` is set to avoid unnecessary joins.
 */
export function buildPlatformGmvScope(
  filters?: PlatformAnalyticsFilters,
  range?: { start: Date; end: Date },
) {
  const replacements: Record<string, unknown> = {};
  const conditions: string[] = [GMV_SUB_ORDER_SQL];

  if (range) {
    conditions.push('o."createdAt" >= :start AND o."createdAt" < :end');
    replacements.start = range.start;
    replacements.end = range.end;
  }
  if (filters?.vendorId) {
    conditions.push('s."vendorId" = :vendorId');
    replacements.vendorId = filters.vendorId;
  }
  if (filters?.orderStatus) {
    conditions.push('s.status = :orderStatus');
    replacements.orderStatus = filters.orderStatus;
  }
  if (filters?.paymentMethod) {
    conditions.push('o."paymentMethod" = :paymentMethod');
    replacements.paymentMethod = filters.paymentMethod;
  }

  let categoryJoin = '';
  let gmvExpr = sqlGmvPaise('s');
  if (filters?.categoryId) {
    categoryJoin = `
      INNER JOIN order_items oi ON oi."subOrderId" = s.id AND oi."deletedAt" IS NULL
      LEFT JOIN product_variants pv ON pv.id = oi."variantId"
      LEFT JOIN products p ON p.id = pv."productId"
    `;
    conditions.push('COALESCE(oi."categoryId", p."categoryId") = :categoryId');
    replacements.categoryId = filters.categoryId;
    gmvExpr = sqlLineSubtotalPaise('oi');
  }

  return {
    categoryJoin,
    gmvExpr,
    whereSql: conditions.join(' AND '),
    replacements,
  };
}

/**
 * Platform GMV, paid GMV, order count and AOV from the one GMV definition the
 * settlement reports use (see GMV_SUB_ORDER_SQL).
 */
export async function queryGmvTotals(
  filters?: PlatformAnalyticsFilters,
  range?: { start: Date; end: Date },
): Promise<{
  gmvPaise: number;
  paidGmvPaise: number;
  orderCount: number;
  aovPaise: number | null;
}> {
  const scope = buildPlatformGmvScope(filters, range);
  const [row] = await sequelize.query<{
    gmvPaise: string;
    paidGmvPaise: string;
    orderCount: string;
  }>(
    `SELECT
       COALESCE(SUM(${scope.gmvExpr}), 0)::bigint AS "gmvPaise",
       COALESCE(SUM(${scope.gmvExpr}) FILTER (
         WHERE o."paymentStatus" = '${PAYMENT_STATUS.PAID}'
       ), 0)::bigint AS "paidGmvPaise",
       COUNT(DISTINCT o.id)::int AS "orderCount"
     FROM sub_orders s
     INNER JOIN orders o ON o.id = s."orderId"
     ${scope.categoryJoin}
     WHERE ${scope.whereSql}`,
    { replacements: scope.replacements, type: QueryTypes.SELECT },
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

export function queryAnalyticsDailyTrend(
  filters: PlatformAnalyticsFilters | undefined,
  range: { start: Date; end: Date },
) {
  const scope = buildPlatformGmvScope(filters, range);
  const day = sqlIstDay('o."createdAt"');
  return sequelize.query<{ date: string; count: string; revenuePaise: string }>(
    `SELECT to_char(${day}, 'YYYY-MM-DD') AS date,
            COUNT(DISTINCT o.id)::int AS count,
            COALESCE(SUM(${scope.gmvExpr}), 0)::bigint AS "revenuePaise"
     FROM sub_orders s
     INNER JOIN orders o ON o.id = s."orderId"
     ${scope.categoryJoin}
     WHERE ${scope.whereSql}
     GROUP BY ${day}
     ORDER BY ${day}`,
    { replacements: scope.replacements, type: QueryTypes.SELECT },
  );
}
