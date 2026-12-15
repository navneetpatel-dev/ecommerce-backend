import { adminService, type PlatformAnalytics } from '@modules/admin/admin.service';
import { assertReportRange } from '../engine/queryHelpers';
import type { ReportFilters } from '../engine/types';

function metric(metric: string, value: number | null, unit: string, extra: number | null = null) {
  return { metric, value, unit, extra };
}

export function analyticsReportRows(data: PlatformAnalytics, vendorScoped: boolean) {
  const orderLabel = vendorScoped ? 'Vendor order status' : 'Checkout order status';
  return [
    metric('GMV (in range)', data.gmv, 'INR'),
    metric('Paid GMV (in range)', data.paidGmv, 'INR'),
    metric('AOV (in range)', data.aov, 'INR'),
    metric('GMV orders (in range)', data.totalOrders, 'Orders'),
    metric('Placed orders (in range, includes cancellations)', data.placedOrders, 'Orders'),
    metric('Customers (in range)', data.totalCustomers, 'Customers'),
    metric('Cancellation rate % (in range)', data.cancellationRate, '%'),
    metric('Returns (in range)', data.returnCount, 'Returns'),
    metric('Return rate % (in range)', data.returnRate, '%'),
    metric('Vendors (current)', data.totalVendors, 'Vendors'),
    metric('GMV growth vs previous period', data.revenueGrowthPct, '%'),
    metric('GMV order growth vs previous period', data.ordersGrowthPct, '%'),
    metric('Pending products (current)', data.pendingProducts, 'Products'),
    metric('Pending vendors (current)', data.pendingVendors, 'Vendors'),
    metric('Pending reviews (current)', data.pendingReviews, 'Reviews'),
    metric('Pending returns (current)', data.pendingReturns, 'Returns'),
    metric('Open support tickets (current)', data.openTickets, 'Tickets'),
    metric('RTO shipments (current)', data.pendingRto, 'Shipments'),
    ...data.ordersByStatus.map(({ status, count }) =>
      metric(`${orderLabel} ${status} (created in range)`, count, 'Orders')),
    ...data.paymentsByStatus.map(({ status, count }) =>
      metric(`Checkout payment status ${status} (created in range)`, count, 'Payments')),
    ...data.ratingDistribution.map(({ rating, count }) =>
      metric(`Approved reviews rated ${rating}/5 (submitted in range)`, count, 'Reviews')),
    ...data.orderVolume.map(({ date, count, revenue }) =>
      metric(`GMV orders ${date}`, count, 'Orders', revenue)),
    ...data.monthlyOrderVolume.map(({ date, count, revenue }) =>
      metric(`Monthly GMV orders ${date.slice(0, 7)}`, count, 'Orders', revenue)),
    ...data.topVendors.map(({ businessName, revenue, sharePercent }) =>
      metric(`Top vendor: ${businessName}`, sharePercent, '% of GMV', revenue)),
    ...data.topCategories.map(({ name, revenue, sharePercent }) =>
      metric(`Top category: ${name}`, sharePercent, '% of GMV', revenue)),
    ...data.topProducts.map(({ name, revenue, unitsSold }) =>
      metric(`Top product: ${name}`, unitsSold, 'Units sold', revenue)),
    metric('Delivery SLA target', data.fulfillmentSLA.targetHours, 'Hours'),
    metric('Deliveries measured for SLA', data.fulfillmentSLA.deliveredCount, 'Deliveries'),
    metric('Deliveries within SLA', data.fulfillmentSLA.onTimePercent, '%'),
    metric('Deliveries outside SLA', data.fulfillmentSLA.latePercent, '%'),
  ];
}

export async function platformAnalyticsQuery(filters: ReportFilters) {
  assertReportRange(filters);
  const data = await adminService.getPlatformAnalytics({
    from: filters.from,
    to: filters.to,
    vendorId: filters.vendorId ?? undefined,
    categoryId: filters.categoryId ?? undefined,
    orderStatus: filters.status ?? undefined,
    paymentMethod: filters.paymentMethod ?? undefined,
    sortBy: filters.sortBy,
  });
  const rows = analyticsReportRows(data, Boolean(filters.vendorId));
  return { rows, total: rows.length };
}
