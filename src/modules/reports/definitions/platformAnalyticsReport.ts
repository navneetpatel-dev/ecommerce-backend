import { queryAnalyticsBreakdowns } from '@modules/admin/analyticsBreakdowns';
import { queryAnalyticsDailyTrend, queryGmvTotals } from '@modules/admin/platformAnalyticsScope';
import { assertReportRange, fromPaise } from '../engine/queryHelpers';
import { queryOrderRates } from '../engine/orderRates';
import type { ReportFilters } from '../engine/types';

export async function platformAnalyticsQuery(filters: ReportFilters) {
  assertReportRange(filters);
  const scope = {
    from: filters.from,
    to: filters.to,
    vendorId: filters.vendorId ?? undefined,
    categoryId: filters.categoryId ?? undefined,
    orderStatus: filters.status ?? undefined,
    paymentMethod: filters.paymentMethod ?? undefined,
  };
  const range = { start: filters.from, end: new Date(filters.to.getTime() + 1) };
  const [totals, rates, breakdowns, orderVolumeRows] = await Promise.all([
    queryGmvTotals(scope, range),
    queryOrderRates(scope),
    queryAnalyticsBreakdowns(scope),
    queryAnalyticsDailyTrend(scope, range),
  ]);
  const gmv = fromPaise(totals.gmvPaise);
  const paidGmv = fromPaise(totals.paidGmvPaise);
  const aov = fromPaise(totals.aovPaise ?? 0);
  const gmvOrderCount = totals.orderCount;

  const rows: Record<string, unknown>[] = [
    { metric: 'GMV (in range)', value: gmv, extra: null },
    { metric: 'Paid GMV (in range)', value: paidGmv, extra: null },
    { metric: 'AOV (in range)', value: aov, extra: null },
    { metric: 'GMV orders (in range)', value: gmvOrderCount, extra: null },
    { metric: 'Placed orders (in range, includes cancellations)', value: rates.placedOrders, extra: null },
    { metric: 'Customers (in range)', value: rates.customerCount, extra: null },
    { metric: 'Cancellation rate % (in range)', value: rates.cancellationRate, extra: null },
    { metric: 'Returns (in range)', value: rates.returnCount, extra: null },
    { metric: 'Return rate % (in range)', value: rates.returnRate, extra: null },
    ...breakdowns.ordersByStatus.map(row => ({
      metric: `${filters.vendorId ? "Vendor order status" : "Checkout order status"} ${row.status} (created in range)`, value: row.count, extra: null,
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
