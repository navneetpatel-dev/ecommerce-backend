import { ORDER_STATUS, PAYMENT_METHOD, PAYMENT_STATUS } from '@core/constants/statuses';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { orderReference } from '@modules/orders/orderReference';
import { sqlCodCashDuePaise } from '@modules/shipping/codCollection';
import { createOffsetExportQuery } from '../engine/export/createOffsetExportQuery';
import { assertReportRange, fromPaise, pagedSqlQuery } from '../engine/queryHelpers';
import type { ReportDefinition, ReportFilters } from '../engine/types';

async function codRemittance(filters: ReportFilters) {
  assertReportRange(filters);
  const keptPart = `s.status NOT IN ('${ORDER_STATUS.CANCELLED}', '${ORDER_STATUS.RETURNED}')`;
  const shipmentPaise = 'ROUND(sh."codAmount"::numeric * 100)';
  // Once every kept part has a COD parcel, reconcile its dispatch amount. A subsequent
  // merchandise return can lower the order's value without changing what the carrier collected.
  const selectSql = `
    SELECT
      o.id AS "orderId",
      o."createdAt" AS "createdAt",
      o.status::text AS "orderStatus",
      o."paymentStatus"::text AS "paymentStatus",
      cash."trackingNumbers",
      CASE
        WHEN cash."keptParts" > 0 AND cash."keptParts" = cash."assignedParts"
          THEN cash."assignedPaise"
        ELSE ${sqlCodCashDuePaise('o')}
      END AS "codDuePaise",
      cash."collectedPaise" AS "codCollectedPaise",
      ROUND(COALESCE(o."walletAmountUsed", 0)::numeric * 100)::bigint AS "walletUsedPaise",
      CASE
        WHEN cash."keptParts" = 0 THEN 'RETURNED'
        WHEN o."paymentStatus" = '${PAYMENT_STATUS.PAID}' THEN 'COLLECTED'
        WHEN o.status = '${ORDER_STATUS.DELIVERED}' THEN 'DELIVERED_UNPAID'
        ELSE 'OPEN'
      END AS "codStatus"
    FROM orders o
    CROSS JOIN LATERAL (
      SELECT
        COUNT(*) FILTER (WHERE ${keptPart}) AS "keptParts",
        COUNT(sh."codAmount") FILTER (WHERE ${keptPart}) AS "assignedParts",
        COALESCE(SUM(${shipmentPaise}) FILTER (WHERE ${keptPart}), 0)::bigint AS "assignedPaise",
        COALESCE(SUM(${shipmentPaise}) FILTER (WHERE sh."codCollected"), 0)::bigint AS "collectedPaise",
        STRING_AGG(sh."trackingNumber", ', ' ORDER BY sh."trackingNumber")
          FILTER (WHERE ${keptPart} OR sh."codCollected") AS "trackingNumbers"
      FROM sub_orders s
      LEFT JOIN shipments sh ON sh."subOrderId" = s.id AND sh."deletedAt" IS NULL
      WHERE s."orderId" = o.id AND s."deletedAt" IS NULL
    ) cash
    WHERE o."deletedAt" IS NULL
      AND o."paymentMethod" = '${PAYMENT_METHOD.COD}'
      AND o."createdAt" BETWEEN :from AND :to
      AND o.status <> '${ORDER_STATUS.CANCELLED}'
  `;
  return pagedSqlQuery({
    selectSql,
    orderBySql: `"createdAt" DESC, "orderId" DESC`,
    replacements: { from: filters.from, to: filters.to },
    filters,
    mapRow: (row) => ({
      orderId: row.orderId,
      orderReference: orderReference(String(row.orderId)),
      trackingNumbers: row.trackingNumbers ?? '',
      createdAt: row.createdAt,
      orderStatus: row.orderStatus,
      paymentStatus: row.paymentStatus,
      codAmount: fromPaise(Number(row.codDuePaise ?? 0)),
      codCollected: fromPaise(Number(row.codCollectedPaise ?? 0)),
      walletUsed: fromPaise(Number(row.walletUsedPaise ?? 0)),
      codStatus: row.codStatus,
    }),
  });
}

export const codRemittanceReport: ReportDefinition = {
  type: 'cod-remittance',
  labelKey: 'reportCodRemittance',
  audience: 'admin_finance',
  permissions: [PERMISSIONS.COMMISSION_VIEW],
  vendorScoped: false,
  financial: true,
  columns: [
    { key: 'orderReference', labelKey: 'orderReference' },
    { key: 'trackingNumbers', labelKey: 'trackingNumbers' },
    { key: 'createdAt', labelKey: 'createdAt', format: 'date' },
    { key: 'orderStatus', labelKey: 'orderStatus' },
    { key: 'paymentStatus', labelKey: 'paymentStatus' },
    { key: 'codAmount', labelKey: 'codAmount', format: 'currency' },
    { key: 'codCollected', labelKey: 'codCollected', format: 'currency' },
    { key: 'walletUsed', labelKey: 'walletUsed', format: 'currency' },
    { key: 'codStatus', labelKey: 'codStatus' },
  ],
  query: codRemittance,
  exportQuery: createOffsetExportQuery(codRemittance),
};
