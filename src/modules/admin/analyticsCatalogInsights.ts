import { QueryTypes } from 'sequelize';
import { ORDER_STATUS } from '@core/constants/statuses';
import { sequelize } from '@database/models';
import { fromPaise } from '@modules/pricing/money';
import { sqlLineSubtotalPaise } from '@modules/pricing/frozenMoneySql';
import { buildPlatformGmvScope, type PlatformAnalyticsFilters } from './platformAnalyticsScope';

export const ANALYTICS_FULFILLMENT_SLA_HOURS = 72;

export async function queryAnalyticsCatalogInsights(
  filters: PlatformAnalyticsFilters | undefined,
  range: { start: Date; end: Date },
) {
  const scope = buildPlatformGmvScope(filters, range);
  const rankingJoin = scope.categoryJoin || `
    INNER JOIN order_items oi ON oi."subOrderId" = s.id AND oi."deletedAt" IS NULL
    LEFT JOIN product_variants pv ON pv.id = oi."variantId"`;
  const sort = filters?.sortBy === 'units'
    ? '"unitsSold" DESC, "revenuePaise" DESC'
    : '"revenuePaise" DESC, "unitsSold" DESC';
  const [productRows, [sla]] = await Promise.all([
    sequelize.query<{ id: string; name: string; unitsSold: string; revenuePaise: string }>(
      `SELECT pv."productId" AS id,
              (ARRAY_AGG(oi."productName" ORDER BY oi."createdAt" DESC, oi.id))[1] AS name,
              SUM(oi.quantity)::int AS "unitsSold",
              SUM(${sqlLineSubtotalPaise('oi')})::bigint AS "revenuePaise"
       FROM sub_orders s
       INNER JOIN orders o ON o.id = s."orderId"
       ${rankingJoin}
       WHERE ${scope.whereSql} AND pv."productId" IS NOT NULL
       GROUP BY pv."productId"
       HAVING SUM(oi.quantity) > 0
       ORDER BY ${sort}, pv."productId" LIMIT 10`,
      { replacements: scope.replacements, type: QueryTypes.SELECT },
    ),
    sequelize.query<{ delivered: string; onTime: string }>(
      `SELECT COUNT(DISTINCT s.id)::int AS delivered,
              COUNT(DISTINCT s.id) FILTER (
                WHERE sh."deliveredAt" <= s."createdAt" + :targetHours * interval '1 hour'
              )::int AS "onTime"
       FROM sub_orders s
       INNER JOIN orders o ON o.id = s."orderId"
       INNER JOIN shipments sh ON sh."subOrderId" = s.id AND sh."deletedAt" IS NULL
       ${scope.categoryJoin}
       WHERE ${scope.whereSql} AND s.status = :delivered
         AND sh."deliveredAt" >= s."createdAt"`,
      {
        replacements: {
          ...scope.replacements,
          delivered: ORDER_STATUS.DELIVERED,
          targetHours: ANALYTICS_FULFILLMENT_SLA_HOURS,
        },
        type: QueryTypes.SELECT,
      },
    ),
  ]);
  const deliveredCount = Number(sla?.delivered ?? 0);
  const onTime = Number(sla?.onTime ?? 0);
  const percent = (count: number) =>
    deliveredCount ? Number(((count / deliveredCount) * 100).toFixed(1)) : null;

  return {
    topProducts: productRows.map(({ id, name, unitsSold, revenuePaise }) => ({
      id,
      name: name ?? '',
      unitsSold: Number(unitsSold),
      revenue: fromPaise(Number(revenuePaise)),
    })),
    fulfillmentSLA: {
      targetHours: ANALYTICS_FULFILLMENT_SLA_HOURS,
      deliveredCount,
      onTimePercent: percent(onTime),
      latePercent: percent(deliveredCount - onTime),
    },
  };
}
