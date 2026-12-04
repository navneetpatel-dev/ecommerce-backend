import { QueryTypes } from 'sequelize';
import { PAYMENT_STATUS } from '@core/constants/statuses';
import { sequelize } from '@database/models';
import { queryAnalyticsBreakdowns } from '@modules/admin/analyticsBreakdowns';
import { GMV_SUB_ORDER_SQL, PAID_OR_COD_ORDER_SQL, sqlGmvPaise } from '@modules/pricing/frozenMoneySql';
import { sqlIstDay } from '@modules/pricing/istCalendar';
import { assertReportRange, fromPaise } from '../engine/queryHelpers';
import { queryOrderRates } from '../engine/orderRates';
import type { ReportFilters } from '../engine/types';

export async function platformAnalyticsQuery(filters: ReportFilters) {
  assertReportRange(filters);
  // Orders actually placed in the range (COD, or paid online — not abandoned or failed
  // checkouts), and cancellation / return rates on their parts (engine/orderRates).
  const [rangeStats, rates, breakdowns] = await Promise.all([
    sequelize.query<{ customerCount: string }>(
      `
      SELECT COUNT(DISTINCT o."userId")::int AS "customerCount"
      FROM orders o
      WHERE o."createdAt" BETWEEN :from AND :to
        AND o."deletedAt" IS NULL
        AND ${PAID_OR_COD_ORDER_SQL}
      `,
      {
        replacements: { from: filters.from, to: filters.to },
        type: QueryTypes.SELECT,
      },
    ),
    queryOrderRates({ from: filters.from, to: filters.to }),
    queryAnalyticsBreakdowns({ from: filters.from, to: filters.to }),
  ]);
  const [gmvStats] = await sequelize.query<{
    gmvPaise: string;
    paidGmvPaise: string;
    gmvOrderCount: string;
  }>(
    `
    SELECT
      COALESCE(SUM(${sqlGmvPaise('s')}), 0)::bigint AS "gmvPaise",
      COALESCE(SUM(${sqlGmvPaise('s')}) FILTER (
        WHERE o."paymentStatus" = '${PAYMENT_STATUS.PAID}'
      ), 0)::bigint AS "paidGmvPaise",
      COUNT(DISTINCT o.id)::int AS "gmvOrderCount"
    FROM sub_orders s
    INNER JOIN orders o ON o.id = s."orderId"
    WHERE o."createdAt" BETWEEN :from AND :to
      AND ${GMV_SUB_ORDER_SQL}
    `,
    {
      replacements: { from: filters.from, to: filters.to },
      type: QueryTypes.SELECT,
    },
  );
  const gmvPaise = Number(gmvStats?.gmvPaise ?? 0);
  const gmvOrderCount = Number(gmvStats?.gmvOrderCount ?? 0);
  const gmv = fromPaise(gmvPaise);
  const paidGmv = fromPaise(Number(gmvStats?.paidGmvPaise ?? 0));
  // AOV averages over the orders that contribute GMV, as on the admin dashboard.
  const aov = gmvOrderCount > 0 ? fromPaise(Math.round(gmvPaise / gmvOrderCount)) : 0;
  const orderVolumeRows = await sequelize.query<{ date: string; count: string; revenuePaise: string }>(
    `SELECT to_char(${sqlIstDay('o."createdAt"')}, 'YYYY-MM-DD') AS date,
            COUNT(DISTINCT o.id)::int AS count,
            COALESCE(SUM(${sqlGmvPaise('s')}), 0)::bigint AS "revenuePaise"
     FROM sub_orders s
     INNER JOIN orders o ON o.id = s."orderId"
     WHERE o."createdAt" BETWEEN :from AND :to
       AND ${GMV_SUB_ORDER_SQL}
     GROUP BY ${sqlIstDay('o."createdAt"')}
     ORDER BY ${sqlIstDay('o."createdAt"')} ASC`,
    {
      replacements: { from: filters.from, to: filters.to },
      type: QueryTypes.SELECT,
    },
  );

  const rows: Record<string, unknown>[] = [
    { metric: 'GMV (in range)', value: gmv, extra: null },
    { metric: 'Paid GMV (in range)', value: paidGmv, extra: null },
    { metric: 'AOV (in range)', value: aov, extra: null },
    { metric: 'GMV orders (in range)', value: gmvOrderCount, extra: null },
    { metric: 'Placed orders (in range, includes cancellations)', value: rates.placedOrders, extra: null },
    { metric: 'Customers (in range)', value: Number(rangeStats[0]?.customerCount ?? 0), extra: null },
    { metric: 'Cancellation rate % (in range)', value: rates.cancellationRate, extra: null },
    { metric: 'Returns (in range)', value: rates.returnCount, extra: null },
    { metric: 'Return rate % (in range)', value: rates.returnRate, extra: null },
    ...breakdowns.ordersByStatus.map(row => ({
      metric: `Checkout order status ${row.status} (created in range)`, value: row.count, extra: null,
    })),
    ...breakdowns.paymentsByStatus.map(row => ({
      metric: `Checkout payment status ${row.status} (created in range)`, value: row.count, extra: null,
    })),
    ...breakdowns.ratingDistribution.map(row => ({
      metric: `Approved reviews rated ${row.rating}/5 (submitted in range)`, value: row.count, extra: null,
    })),
    ...orderVolumeRows.map((row) => ({
      metric: `GMV orders ${row.date}`,
      value: Number(row.count),
      extra: fromPaise(Number(row.revenuePaise)),
    })),
  ];
  return { rows, total: rows.length };
}
