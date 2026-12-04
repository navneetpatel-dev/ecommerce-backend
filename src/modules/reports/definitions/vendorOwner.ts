import { Op, literal } from 'sequelize';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { COMMISSION_REFERENCE_TYPE, ORDER_STATUS, ORDER_STATUS_VALUES, PAYOUT_STATUS_VALUES, PRODUCT_STATUS_VALUES, RETURN_STATUS_VALUES } from '@core/constants/statuses';
import { sequelize } from '@database/models';
import { CommissionLedger } from '@database/models/commissionLedger.model';
import { TdsLedger } from '@database/models/tdsLedger.model';
import { Payout } from '@database/models/payout.model';
import { SubOrder } from '@database/models/subOrder.model';
import { OrderItem } from '@database/models/orderItem.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { Product } from '@database/models/product.model';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { categorySubtreeSql, inCategoryTree } from '@core/catalog/categoryTree';
import type { ReportDefinition, ReportFilters } from '../engine/types';
import { createOffsetExportQuery } from '../engine/export/createOffsetExportQuery';
import {
  ledgerCouponSplitPaise,
  sqlFrozenPaise,
  sqlLedgerOnPaidOrder,
  sqlLedgerPlatformDiscountPaise,
  sqlLedgerVendorDiscountPaise,
  sqlVendorNetPayoutPaise,
  vendorNetPayoutPaise,
} from '@modules/pricing/frozenMoneySql';
import { toPaise } from '@modules/pricing/money';
import { inventoryValuation } from '@modules/pricing/displayMoney';
import {
  assertReportRange,
  frozenPaise,
  fromPaise,
  dateBetween,
  paidOrderInclude,
  REPORTABLE_ORDER_SQL,
  TCS_LEDGER_ORDER_SQL,
  pagedFindAndCount,
  pagedSqlQuery,
  COMMISSION_STATUS,
} from '../engine/queryHelpers';
import { keysetSqlQuery, type KeysetOrderCol } from '../engine/export/keysetSqlQuery';
import { gstPeriodOf } from '@modules/pricing/gstPeriod';
import { gstDocumentReplacements, scopedGstDocumentLinesSql } from '../engine/gstDocumentsSql';

function vendorScopeWhere(filters: ReportFilters): Record<string, unknown> {
  const vendorId = filters.scopedVendorId ?? filters.vendorId ?? null;
  return vendorId ? { vendorId } : {};
}

function hoursBetween(from: Date, to: Date): number {
  return Math.round(((to.getTime() - from.getTime()) / 3_600_000) * 100) / 100;
}

function periodKey(period: string | null | undefined, date: Date): string {
  if (period) return period;
  // Rows without a stored period: the filing month in India time.
  return gstPeriodOf(date);
}

const DISCOUNT_PAISE_SQL = sqlFrozenPaise('cl', 'discountAmountPaise');

async function vendorSales(filters: ReportFilters) {
  assertReportRange(filters);

  const { rows, total } = await pagedFindAndCount(
    SubOrder,
    {
      // A cancelled or RTO'd (RETURNED) part was refunded: not a sale.
      where: {
        ...vendorScopeWhere(filters),
        status: { [Op.notIn]: [ORDER_STATUS.CANCELLED, ORDER_STATUS.RETURNED] },
      },
      include: [paidOrderInclude(filters.from, filters.to)],
      order: [['createdAt', 'DESC']],
    },
    filters,
  );

  return { rows: rows.map(mapVendorSalesRow), total };
}

function mapVendorSalesRow(sub: SubOrder | Record<string, unknown>) {
  // Serves both SubOrder instances (paged query) and raw SQL rows (keyset export).
  const row = sub as Record<string, unknown> & {
    taxInvoiceNumber?: string;
    order?: { createdAt?: Date };
  };
  return {
    subOrderId: String(row.subOrderId ?? row.id ?? ''),
    orderId: String(row.orderId ?? ''),
    taxInvoiceNumber: String(row.taxInvoiceNumber ?? 'Awaiting dispatch'),
    status: String(row.status ?? ''),
    subtotal: fromPaise(frozenPaise(row.subtotalPaise)),
    taxAmount: fromPaise(frozenPaise(row.taxAmountPaise)),
    discountAmount: fromPaise(frozenPaise(row.discountAmountPaise)),
    netPayout: fromPaise(frozenPaise(row.netPayoutAmountPaise)),
    createdAt: (row.order?.createdAt ?? row.createdAt) as Date,
  };
}

const VENDOR_SALES_KEYSET: KeysetOrderCol[] = [
  { column: 'createdAt', direction: 'DESC' },
  { column: 'subOrderId', direction: 'DESC' },
];

function vendorSalesSelectSql(): string {
  return `
    SELECT
      s.id AS "subOrderId",
      s."orderId" AS "orderId",
      COALESCE(s."taxInvoiceNumber", 'Awaiting dispatch') AS "taxInvoiceNumber",
      s.status AS status,
      s."subtotalPaise" AS "subtotalPaise",
      s."taxAmountPaise" AS "taxAmountPaise",
      s."discountAmountPaise" AS "discountAmountPaise",
      s."netPayoutAmountPaise" AS "netPayoutAmountPaise",
      o."createdAt" AS "createdAt"
    FROM sub_orders s
    INNER JOIN orders o ON o.id = s."orderId" AND o."deletedAt" IS NULL
    WHERE s."deletedAt" IS NULL
      AND s.status NOT IN ('${ORDER_STATUS.CANCELLED}', '${ORDER_STATUS.RETURNED}')
      AND o."createdAt" BETWEEN :from AND :to
      AND ${REPORTABLE_ORDER_SQL}
      AND (:vendorId::uuid IS NULL OR s."vendorId" = :vendorId)
  `;
}

async function vendorSalesExport(
  filters: ReportFilters,
  cursor: { values: unknown[] } | null,
  limit: number,
) {
  assertReportRange(filters);
  const vendorId = filters.scopedVendorId ?? filters.vendorId ?? null;
  const page = await keysetSqlQuery({
    selectSql: vendorSalesSelectSql(),
    order: VENDOR_SALES_KEYSET,
    replacements: { from: filters.from, to: filters.to, vendorId },
    limit,
    cursor,
    mapRow: (row) => mapVendorSalesRow(row),
  });
  return { rows: page.rows, nextCursor: page.nextCursor };
}

/**
 * Per-order-item GST breakdown, as displayed on the `vendor-gst-sales` report.
 * Shared with the commissions module so commission ledger rows can surface
 * the same taxable amount / CGST / SGST / IGST / total tax figures.
 */
export function computeOrderItemGst(item: OrderItem): {
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  tax: number;
} {
  const tb = (item.taxBreakdown ?? {}) as Record<string, unknown>;
  return {
    taxable: fromPaise(frozenPaise(item.taxableAmountPaise)),
    cgst: Number(tb.cgst ?? 0),
    sgst: Number(tb.sgst ?? 0),
    igst: Number(tb.igst ?? 0),
    tax: fromPaise(frozenPaise(item.taxAmountPaise)),
  };
}

export interface SubOrderGstBreakdown {
  taxableAmount: number;
  cgst: number;
  sgst: number;
  igst: number;
  taxAmount: number;
}

/**
 * Aggregates `computeOrderItemGst` across every order item belonging to each
 * sub-order, keyed by subOrderId. Used by the commissions ledger so each
 * commission row can show the GST that was charged on that sale without
 * duplicating the report's tax-breakdown logic.
 */
export async function getGstBreakdownForSubOrders(
  subOrderIds: string[],
): Promise<Map<string, SubOrderGstBreakdown>> {
  const map = new Map<string, SubOrderGstBreakdown>();
  if (!subOrderIds.length) return map;

  const items = await OrderItem.findAll({
    where: { subOrderId: { [Op.in]: subOrderIds } },
  });

  // Summed in paise so the ledger never shows float drift (12.300000000000001).
  const paiseBySubOrder = new Map<string, SubOrderGstBreakdown>();
  for (const item of items) {
    const g = computeOrderItemGst(item);
    const acc = paiseBySubOrder.get(item.subOrderId) ?? {
      taxableAmount: 0,
      cgst: 0,
      sgst: 0,
      igst: 0,
      taxAmount: 0,
    };
    acc.taxableAmount += toPaise(g.taxable);
    acc.cgst += toPaise(g.cgst);
    acc.sgst += toPaise(g.sgst);
    acc.igst += toPaise(g.igst);
    acc.taxAmount += toPaise(g.tax);
    paiseBySubOrder.set(item.subOrderId, acc);
  }
  for (const [subOrderId, paise] of paiseBySubOrder) {
    map.set(subOrderId, {
      taxableAmount: fromPaise(paise.taxableAmount),
      cgst: fromPaise(paise.cgst),
      sgst: fromPaise(paise.sgst),
      igst: fromPaise(paise.igst),
      taxAmount: fromPaise(paise.taxAmount),
    });
  }

  return map;
}

/**
 * The vendor's GST sales, line by line, as filed: each tax invoice line as issued (HSN,
 * rate, CGST / SGST / IGST frozen with it) and each credit note line (returns, RTOs)
 * as a negative row, dated by the document. Cancelled and never-dispatched parts have
 * no invoice, so they are not here.
 */
function vendorGstSalesSelectSql(): string {
  return `
    SELECT
      d."docType",
      d."documentNumber" AS "invoiceId",
      d."documentDate",
      d."orderId",
      d."subOrderId",
      d."orderItemId",
      COALESCE(oi."productName", '') AS "productName",
      COALESCE(NULLIF(d."hsnCode", ''), 'UNKNOWN') AS "hsnCode",
      COALESCE(d."gstRate", 0) AS "gstRate",
      d.qty,
      d."taxablePaise",
      d."cgstPaise",
      d."sgstPaise",
      d."igstPaise"
    FROM (${scopedGstDocumentLinesSql()}) d
    LEFT JOIN order_items oi ON oi.id = d."orderItemId"
    WHERE d.source = 'GOODS'
      AND (:categoryId::uuid IS NULL OR d."categoryId" IN ${categorySubtreeSql(':categoryId')})
  `;
}

async function vendorGstSales(filters: ReportFilters) {
  assertReportRange(filters);
  return pagedSqlQuery({
    selectSql: vendorGstSalesSelectSql(),
    orderBySql: `"documentDate" DESC, "invoiceId" ASC, "orderItemId" ASC`,
    replacements: {
      from: filters.from,
      to: filters.to,
      vendorId: filters.scopedVendorId ?? filters.vendorId ?? null,
      categoryId: filters.categoryId ?? null,
      ...(await gstDocumentReplacements()),
    },
    filters,
    mapRow: (row) => {
      const cgst = Number(row.cgstPaise ?? 0);
      const sgst = Number(row.sgstPaise ?? 0);
      const igst = Number(row.igstPaise ?? 0);
      return {
        docType: String(row.docType ?? ''),
        orderId: row.orderId ?? null,
        subOrderId: row.subOrderId ?? null,
        invoiceId: row.invoiceId ?? null,
        documentNumber: String(row.invoiceId ?? row.documentNumber ?? ''),
        documentDate: row.documentDate,
        productName: String(row.productName ?? ''),
        hsnCode: String(row.hsnCode ?? 'UNKNOWN'),
        gstRate: Number(row.gstRate ?? 0),
        qty: Number(row.qty ?? 0),
        taxable: fromPaise(Number(row.taxablePaise ?? 0)),
        cgst: fromPaise(cgst),
        sgst: fromPaise(sgst),
        igst: fromPaise(igst),
        tax: fromPaise(cgst + sgst + igst),
      };
    },
  });
}

/**
 * TCS the platform collected on the vendor's sales (GSTR-8), which the vendor claims as
 * a credit: the same rows as the platform's GSTR-8 — a collection and its reversal both
 * stay when a part later came back (RTO), each in its own period.
 */
async function vendorTcsCredit(filters: ReportFilters) {
  assertReportRange(filters);
  return pagedSqlQuery({
    selectSql: `
      SELECT t.*
      FROM tcs_ledgers t
      INNER JOIN orders o ON o.id = t."orderId" AND o."deletedAt" IS NULL
      WHERE t."deletedAt" IS NULL
        AND t."createdAt" BETWEEN :from AND :to
        AND ${TCS_LEDGER_ORDER_SQL}
        AND (:vendorId::uuid IS NULL OR t."vendorId" = :vendorId)
    `,
    orderBySql: `"createdAt" DESC, id DESC`,
    replacements: {
      from: filters.from,
      to: filters.to,
      vendorId: filters.scopedVendorId ?? filters.vendorId ?? null,
    },
    filters,
    mapRow: (row) => ({
      orderId: row.orderId,
      subOrderId: row.subOrderId,
      period: periodKey(row.period as string | null, row.createdAt as Date),
      section: String(row.section ?? '52'),
      entryType: String(row.entryType ?? 'COLLECTION'),
      vendorGstin: row.vendorGstin ?? null,
      placeOfSupplyState: row.placeOfSupplyState ?? null,
      taxableValue: fromPaise(Number(row.taxableAmountPaise ?? 0)),
      tcsCgst: fromPaise(Number(row.tcsCgstPaise ?? 0)),
      tcsSgst: fromPaise(Number(row.tcsSgstPaise ?? 0)),
      tcsIgst: fromPaise(Number(row.tcsIgstPaise ?? 0)),
      tcsTotal: fromPaise(Number(row.tcsAmountPaise ?? 0)),
      createdAt: row.createdAt,
    }),
  });
}

async function vendorTdsCertificate(filters: ReportFilters) {
  assertReportRange(filters);

  const { rows, total } = await pagedFindAndCount(
    TdsLedger,
    {
      where: {
        ...vendorScopeWhere(filters),
        createdAt: dateBetween(filters.from, filters.to),
      },
      order: [['createdAt', 'DESC']],
    },
    filters,
  );

  return {
    rows: rows.map((row) => ({
      orderId: row.orderId,
      subOrderId: row.subOrderId,
      payoutId: row.payoutId,
      period: periodKey(row.period, row.createdAt as Date),
      section: row.section || '194O',
      grossTaxable: fromPaise(Number(row.taxableAmountPaise ?? 0)),
      tdsAmount: fromPaise(Number(row.tdsAmountPaise ?? 0)),
      createdAt: row.createdAt,
    })),
    total,
  };
}

async function vendorPayoutStatement(filters: ReportFilters) {
  assertReportRange(filters);

  const where: Record<string, unknown> = {
    ...vendorScopeWhere(filters),
    createdAt: dateBetween(filters.from, filters.to),
  };
  if (filters.status) where.status = filters.status;

  const { rows, total } = await pagedFindAndCount(
    Payout,
    {
      where,
      order: [['createdAt', 'DESC']],
    },
    filters,
  );

  return {
    rows: rows.map((p) => ({
      payoutId: p.id,
      grossAmount: fromPaise(Number(p.grossPaise ?? 0)),
      tdsAmount: fromPaise(Number(p.tdsPaise ?? 0)),
      commissionGstAmount: fromPaise(Number(p.commissionGstPaise ?? 0)),
      adjustmentAmount: fromPaise(Number(p.adjustmentPaise ?? 0)),
      amount: Number(p.amount ?? 0),
      status: p.status,
      periodStart: p.periodStart,
      periodEnd: p.periodEnd,
      paidAt: p.paidAt,
      paymentReferenceNumber: p.paymentReferenceNumber,
      createdAt: p.createdAt,
    })),
    total,
  };
}

const VENDOR_PAYOUT_KEYSET: KeysetOrderCol[] = [
  { column: 'createdAt', direction: 'DESC' },
  { column: 'payoutId', direction: 'DESC' },
];

function mapVendorPayoutRow(row: Record<string, unknown>) {
  return {
    payoutId: String(row.payoutId ?? ''),
    grossAmount: fromPaise(Number(row.grossPaise ?? 0)),
    tdsAmount: fromPaise(Number(row.tdsPaise ?? 0)),
    commissionGstAmount: fromPaise(Number(row.commissionGstPaise ?? 0)),
    adjustmentAmount: fromPaise(Number(row.adjustmentPaise ?? 0)),
    amount: Number(row.amount ?? 0),
    status: String(row.status ?? ''),
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    paidAt: row.paidAt,
    createdAt: row.createdAt,
  };
}

function vendorPayoutSelectSql(): string {
  return `
    SELECT
      p.id AS "payoutId",
      p."grossPaise" AS "grossPaise",
      p."tdsPaise" AS "tdsPaise",
      p."commissionGstPaise" AS "commissionGstPaise",
      p."adjustmentPaise" AS "adjustmentPaise",
      p.amount AS amount,
      p.status AS status,
      p."periodStart" AS "periodStart",
      p."periodEnd" AS "periodEnd",
      p."paidAt" AS "paidAt",
      p."createdAt" AS "createdAt"
    FROM payouts p
    WHERE p."deletedAt" IS NULL
      AND p."createdAt" BETWEEN :from AND :to
      AND (:vendorId::uuid IS NULL OR p."vendorId" = :vendorId)
      AND (:status::text IS NULL OR p.status::text = :status)
  `;
}

async function vendorPayoutStatementExport(
  filters: ReportFilters,
  cursor: { values: unknown[] } | null,
  limit: number,
) {
  assertReportRange(filters);
  const vendorId = filters.scopedVendorId ?? filters.vendorId ?? null;
  const page = await keysetSqlQuery({
    selectSql: vendorPayoutSelectSql(),
    order: VENDOR_PAYOUT_KEYSET,
    replacements: {
      from: filters.from,
      to: filters.to,
      vendorId,
      status: filters.status ?? null,
    },
    limit,
    cursor,
    mapRow: (row) => mapVendorPayoutRow(row),
  });
  return { rows: page.rows, nextCursor: page.nextCursor };
}

const COMMISSION_LEDGER_KEYSET: KeysetOrderCol[] = [
  { column: 'createdAt', direction: 'DESC' },
  { column: 'ledgerId', direction: 'DESC' },
];

function mapCommissionLedgerExportRow(row: Record<string, unknown>) {
  return {
    subOrderId: String(row.subOrderId ?? ''),
    status: String(row.status ?? ''),
    saleAmount: fromPaise(Number(row.salePaise ?? 0)),
    commissionRate: Number(row.commissionRate ?? 0),
    commissionAmount: fromPaise(Number(row.commissionPaise ?? 0)),
    tcsAmount: fromPaise(Number(row.tcsPaise ?? 0)),
    netPayout: fromPaise(Number(row.netPaise ?? 0)),
    createdAt: row.createdAt as Date,
  };
}

function commissionLedgerSelectSql(): string {
  return `
    SELECT
      cl.id AS "ledgerId",
      cl."subOrderId" AS "subOrderId",
      cl.status AS status,
      ${sqlFrozenPaise('cl', 'saleAmountPaise')} AS "salePaise",
      cl."commissionRate" AS "commissionRate",
      ${sqlFrozenPaise('cl', 'commissionAmountPaise')} AS "commissionPaise",
      ${sqlFrozenPaise('cl', 'tcsAmountPaise')} AS "tcsPaise",
      ${sqlVendorNetPayoutPaise('cl')} AS "netPaise",
      cl."createdAt" AS "createdAt"
    FROM commission_ledgers cl
    WHERE cl."deletedAt" IS NULL
      AND cl."createdAt" BETWEEN :from AND :to
      AND cl.status <> :clawedBack
      AND ${sqlLedgerOnPaidOrder('cl')}
      AND (:vendorId::uuid IS NULL OR cl."vendorId" = :vendorId)
  `;
}

async function vendorCommissionDeductedExport(
  filters: ReportFilters,
  cursor: { values: unknown[] } | null,
  limit: number,
) {
  assertReportRange(filters);
  const vendorId = filters.scopedVendorId ?? filters.vendorId ?? null;
  const page = await keysetSqlQuery({
    selectSql: commissionLedgerSelectSql(),
    order: COMMISSION_LEDGER_KEYSET,
    replacements: {
      from: filters.from,
      to: filters.to,
      vendorId,
      clawedBack: COMMISSION_STATUS.CLAWED_BACK,
    },
    limit,
    cursor,
    mapRow: mapCommissionLedgerExportRow,
  });
  return { rows: page.rows, nextCursor: page.nextCursor };
}

const SUB_ORDER_SLA_KEYSET: KeysetOrderCol[] = [
  { column: 'createdAt', direction: 'DESC' },
  { column: 'subOrderId', direction: 'DESC' },
];

/**
 * A vendor's parts placed in the range, with when each was delivered: the shipment's
 * delivered time (older parts without one: their last update), not the part's last
 * update, which a later return or edit moves.
 */
function vendorFulfillmentSlaSelectSql(): string {
  return `
    SELECT
      s.id AS "subOrderId",
      s."orderId" AS "orderId",
      s.status AS status,
      s."createdAt" AS "createdAt",
      CASE WHEN s.status = '${ORDER_STATUS.DELIVERED}'
        THEN COALESCE(sh."deliveredAt", s."updatedAt") END AS "deliveredAt"
    FROM sub_orders s
    LEFT JOIN shipments sh ON sh."subOrderId" = s.id AND sh."deletedAt" IS NULL
    WHERE s."deletedAt" IS NULL
      AND s."createdAt" BETWEEN :from AND :to
      AND (:vendorId::uuid IS NULL OR s."vendorId" = :vendorId)
      AND (:status::text IS NULL OR s.status::text = :status)
  `;
}

function vendorFulfillmentSlaReplacements(filters: ReportFilters): Record<string, unknown> {
  return {
    from: filters.from,
    to: filters.to,
    vendorId: filters.scopedVendorId ?? filters.vendorId ?? null,
    status: filters.status ?? null,
  };
}

function mapVendorFulfillmentSlaRow(row: Record<string, unknown>) {
  const created = row.createdAt as Date;
  const delivered = (row.deliveredAt as Date | null) ?? null;
  return {
    subOrderId: String(row.subOrderId ?? ''),
    orderId: String(row.orderId ?? ''),
    status: String(row.status ?? ''),
    createdAt: created,
    deliveredAt: delivered,
    hoursToDeliver: delivered ? hoursBetween(new Date(created), new Date(delivered)) : null,
  };
}

async function vendorFulfillmentSlaExport(
  filters: ReportFilters,
  cursor: { values: unknown[] } | null,
  limit: number,
) {
  assertReportRange(filters);
  const page = await keysetSqlQuery({
    selectSql: vendorFulfillmentSlaSelectSql(),
    order: SUB_ORDER_SLA_KEYSET,
    replacements: vendorFulfillmentSlaReplacements(filters),
    limit,
    cursor,
    mapRow: mapVendorFulfillmentSlaRow,
  });
  return { rows: page.rows, nextCursor: page.nextCursor };
}

const RETURN_REFUND_KEYSET: KeysetOrderCol[] = [
  { column: 'createdAt', direction: 'DESC' },
  { column: 'returnId', direction: 'DESC' },
];

async function vendorReturnRefundExport(
  filters: ReportFilters,
  cursor: { values: unknown[] } | null,
  limit: number,
) {
  assertReportRange(filters);
  const vendorId = filters.scopedVendorId ?? filters.vendorId ?? null;
  const page = await keysetSqlQuery({
    selectSql: `
      SELECT
        r.id AS "returnId",
        so."orderId" AS "orderId",
        r."subOrderId" AS "subOrderId",
        r."orderItemId" AS "orderItemId",
        r."reasonCode" AS "reasonCode",
        r.status AS status,
        r."refundAmount" AS "refundAmount",
        r."createdAt" AS "createdAt",
        r."resolvedAt" AS "resolvedAt"
      FROM return_requests r
      INNER JOIN sub_orders so ON so.id = r."subOrderId" AND so."deletedAt" IS NULL
      WHERE r."deletedAt" IS NULL
        AND r."createdAt" BETWEEN :from AND :to
        AND (:vendorId::uuid IS NULL OR so."vendorId" = :vendorId)
        AND (:status::text IS NULL OR r.status::text = :status)
    `,
    order: RETURN_REFUND_KEYSET,
    replacements: { from: filters.from, to: filters.to, vendorId, status: filters.status ?? null },
    limit,
    cursor,
    mapRow: (row) => {
      const created = row.createdAt as Date;
      const resolved = row.resolvedAt as Date | null;
      return {
        id: String(row.returnId ?? ''),
        orderId: String(row.orderId ?? ''),
        subOrderId: String(row.subOrderId ?? ''),
        orderItemId: String(row.orderItemId ?? ''),
        reasonCode: String(row.reasonCode ?? ''),
        status: String(row.status ?? ''),
        refundAmount: Number(row.refundAmount ?? 0),
        turnaroundHours: resolved ? hoursBetween(created, resolved) : null,
        createdAt: created,
        resolvedAt: resolved,
      };
    },
  });
  return { rows: page.rows, nextCursor: page.nextCursor };
}

async function vendorCommissionDeducted(filters: ReportFilters) {
  assertReportRange(filters);

  const { rows, total } = await pagedFindAndCount(
    CommissionLedger,
    {
      where: {
        ...vendorScopeWhere(filters),
        createdAt: dateBetween(filters.from, filters.to),
        status: { [Op.ne]: COMMISSION_STATUS.CLAWED_BACK },
        // Only sales that are real money: not an online checkout still awaiting payment.
        [Op.and]: [literal(sqlLedgerOnPaidOrder('"CommissionLedger"'))],
      },
      order: [['createdAt', 'DESC']],
    },
    filters,
  );

  return {
    rows: rows.map((ledger) => ({
      subOrderId: ledger.subOrderId,
      status: ledger.status,
      saleAmount: fromPaise(frozenPaise(ledger.saleAmountPaise)),
      commissionRate: Number(ledger.commissionRate ?? 0),
      commissionAmount: fromPaise(
        frozenPaise(ledger.commissionAmountPaise),
      ),
      tcsAmount: fromPaise(frozenPaise(ledger.tcsAmountPaise)),
      netPayout: fromPaise(vendorNetPayoutPaise(ledger)),
      createdAt: ledger.createdAt,
    })),
    total,
  };
}

/**
 * The discounts on a vendor's sales (and returns after payout), per ledger, split
 * between the vendor's own coupons and the platform's — a stacked order carries both,
 * whatever the ledger's single bearer. Excluding GST.
 */
async function vendorDiscountCost(filters: ReportFilters) {
  assertReportRange(filters);

  const scope = vendorScopeWhere(filters);
  const vendorId = (scope.vendorId as string | undefined) ?? null;
  const saleOrReturn = `("CommissionLedger"."referenceType" IS NULL OR "CommissionLedger"."referenceType" = '${COMMISSION_REFERENCE_TYPE.RETURN_CLAWBACK}')`;

  const where: Record<string, unknown> = {
    ...scope,
    createdAt: dateBetween(filters.from, filters.to),
    status: { [Op.ne]: COMMISSION_STATUS.CLAWED_BACK },
    discountAmountPaise: { [Op.ne]: 0 },
    [Op.and]: [literal(sqlLedgerOnPaidOrder('"CommissionLedger"')), literal(saleOrReturn)],
  };

  const vendorClause = vendorId ? 'AND cl."vendorId" = :vendorId' : '';
  const replacements: Record<string, unknown> = {
    from: filters.from,
    to: filters.to,
    clawedBack: COMMISSION_STATUS.CLAWED_BACK,
    clawback: COMMISSION_REFERENCE_TYPE.RETURN_CLAWBACK,
  };
  if (vendorId) replacements.vendorId = vendorId;

  const [{ rows, total }, [metaRows]] = await Promise.all([
    pagedFindAndCount(
      CommissionLedger,
      {
        where,
        order: [['createdAt', 'DESC']],
      },
      filters,
    ),
    sequelize.query(
      `
      SELECT
        COALESCE(SUM(${sqlLedgerVendorDiscountPaise('cl')}), 0)::bigint AS "ownCouponsPaise",
        COALESCE(SUM(${sqlLedgerPlatformDiscountPaise('cl')}), 0)::bigint AS "platformCouponsPaise"
      FROM commission_ledgers cl
      WHERE cl."deletedAt" IS NULL
        AND cl."createdAt" BETWEEN :from AND :to
        AND cl.status <> :clawedBack
        AND (cl."referenceType" IS NULL OR cl."referenceType" = :clawback)
        AND (${DISCOUNT_PAISE_SQL}) <> 0
        AND ${sqlLedgerOnPaidOrder('cl')}
        ${vendorClause}
      `,
      { replacements },
    ),
  ]);

  const metaRow = (metaRows as Array<{ ownCouponsPaise: string | number; platformCouponsPaise: string | number }>)[0];

  return {
    rows: rows.map((ledger) => {
      const split = ledgerCouponSplitPaise(ledger);
      return {
        subOrderId: ledger.subOrderId,
        vendorDiscount: fromPaise(split.vendorPaise),
        platformDiscount: fromPaise(split.platformPaise),
        discountAmount: fromPaise(frozenPaise(ledger.discountAmountPaise)),
        createdAt: ledger.createdAt,
      };
    }),
    total,
    meta: {
      ownCoupons: fromPaise(Number(metaRow?.ownCouponsPaise ?? 0)),
      platformCouponsOnMyItems: fromPaise(Number(metaRow?.platformCouponsPaise ?? 0)),
    },
  };
}

async function vendorReturnRefund(filters: ReportFilters) {
  assertReportRange(filters);

  const where: Record<string, unknown> = { createdAt: dateBetween(filters.from, filters.to) };
  if (filters.status) where.status = filters.status;

  const { rows, total } = await pagedFindAndCount(
    ReturnRequest,
    {
      where,
      include: [
        {
          model: SubOrder,
          as: 'subOrder',
          required: true,
          where: vendorScopeWhere(filters),
          attributes: ['id', 'vendorId', 'orderId'],
        },
      ],
      order: [['createdAt', 'DESC']],
    },
    filters,
  );

  return {
    rows: rows.map((r) => {
      const created = r.createdAt as Date;
      const resolved = r.resolvedAt;
      return {
        id: r.id,
        orderId: (r as ReturnRequest & { subOrder?: SubOrder }).subOrder?.orderId ?? null,
        subOrderId: r.subOrderId,
        orderItemId: r.orderItemId,
        reasonCode: r.reasonCode,
        status: r.status,
        refundAmount: Number(r.refundAmount ?? 0),
        turnaroundHours: resolved ? hoursBetween(created, resolved as Date) : null,
        createdAt: created,
        resolvedAt: resolved,
      };
    }),
    total,
  };
}

async function vendorInventory(filters: ReportFilters) {
  assertReportRange(filters);

  const productWhere: Record<string, unknown> = { ...vendorScopeWhere(filters) };
  if (filters.categoryId) productWhere.categoryId = inCategoryTree(filters.categoryId);
  if (filters.status) productWhere.status = filters.status;

  const { rows, total } = await pagedFindAndCount(
    ProductVariant,
    {
      // Stock as it stands now: the dates do not narrow it.
      include: [
        {
          model: Product,
          as: 'product',
          required: true,
          where: productWhere,
          attributes: ['id', 'name', 'categoryId', 'status', 'vendorId'],
        },
      ],
      order: [['sku', 'ASC']],
    },
    filters,
  );

  return {
    rows: rows.map((v) => {
      const product = (v as ProductVariant & { product?: Product }).product;
      const stock = Number(v.stock ?? 0);
      const price = Number(v.price ?? 0);
      const lowStockAt = Number(v.lowStockAt ?? 0);
      return {
        variantId: v.id,
        sku: v.sku,
        productId: product?.id ?? v.productId,
        productName: product?.name ?? '',
        categoryId: product?.categoryId ?? null,
        stock,
        lowStockAt,
        isLowStock: stock <= lowStockAt,
        price,
        valuation: inventoryValuation(price, stock),
      };
    }),
    total,
  };
}

async function vendorFulfillmentSla(filters: ReportFilters) {
  assertReportRange(filters);
  return pagedSqlQuery({
    selectSql: vendorFulfillmentSlaSelectSql(),
    orderBySql: `"createdAt" DESC, "subOrderId" DESC`,
    replacements: vendorFulfillmentSlaReplacements(filters),
    filters,
    mapRow: mapVendorFulfillmentSlaRow,
  });
}

export const vendorOwnerReports: ReportDefinition[] = [
  {
    type: 'vendor-sales',
    labelKey: 'reportVendorSales',
    audience: 'vendor_owner',
    permissions: [PERMISSIONS.PAYOUT_VIEW],
    vendorScoped: true,
    financial: true,
    columns: [
      { key: 'taxInvoiceNumber', labelKey: 'taxInvoiceNumber' },
      { key: 'status', labelKey: 'status' },
      { key: 'subtotal', labelKey: 'subtotal', format: 'currency' },
      { key: 'taxAmount', labelKey: 'taxAmount', format: 'currency' },
      { key: 'discountAmount', labelKey: 'discountAmount', format: 'currency' },
      { key: 'netPayout', labelKey: 'netPayout', format: 'currency' },
      { key: 'createdAt', labelKey: 'createdAt', format: 'date' },
    ],
    query: vendorSales,
    exportQuery: vendorSalesExport,
  },
  {
    type: 'vendor-gst-sales',
    labelKey: 'reportVendorGstSales',
    audience: 'vendor_owner',
    permissions: [PERMISSIONS.PAYOUT_VIEW],
    vendorScoped: true,
    financial: true,
    columns: [
      { key: 'docType', labelKey: 'docType' },
      { key: 'documentNumber', labelKey: 'documentNumber' },
      { key: 'documentDate', labelKey: 'documentDate', format: 'date' },
      { key: 'productName', labelKey: 'productName' },
      { key: 'hsnCode', labelKey: 'hsnCode' },
      { key: 'gstRate', labelKey: 'gstRate', format: 'number' },
      { key: 'qty', labelKey: 'qty', format: 'number' },
      { key: 'taxable', labelKey: 'taxable', format: 'currency' },
      { key: 'cgst', labelKey: 'cgst', format: 'currency' },
      { key: 'sgst', labelKey: 'sgst', format: 'currency' },
      { key: 'igst', labelKey: 'igst', format: 'currency' },
      { key: 'tax', labelKey: 'tax', format: 'currency' },
    ],
    query: vendorGstSales,
    exportQuery: createOffsetExportQuery(vendorGstSales),
  },
  {
    type: 'vendor-tcs-credit',
    labelKey: 'reportVendorTcsCredit',
    audience: 'vendor_owner',
    permissions: [PERMISSIONS.PAYOUT_VIEW],
    vendorScoped: true,
    financial: true,
    columns: [
      { key: 'period', labelKey: 'period' },
      { key: 'section', labelKey: 'section' },
      { key: 'entryType', labelKey: 'entryType' },
      { key: 'vendorGstin', labelKey: 'vendorGstin' },
      { key: 'placeOfSupplyState', labelKey: 'placeOfSupplyState' },
      { key: 'taxableValue', labelKey: 'taxableValue', format: 'currency' },
      { key: 'tcsCgst', labelKey: 'tcsCgst', format: 'currency' },
      { key: 'tcsSgst', labelKey: 'tcsSgst', format: 'currency' },
      { key: 'tcsIgst', labelKey: 'tcsIgst', format: 'currency' },
      { key: 'tcsTotal', labelKey: 'tcsTotal', format: 'currency' },
      { key: 'createdAt', labelKey: 'createdAt', format: 'date' },
    ],
    query: vendorTcsCredit,
    exportQuery: createOffsetExportQuery(vendorTcsCredit),
  },
  {
    type: 'vendor-tds-certificate',
    labelKey: 'reportVendorTdsCertificate',
    audience: 'vendor_owner',
    permissions: [PERMISSIONS.PAYOUT_VIEW],
    vendorScoped: true,
    financial: true,
    columns: [
      { key: 'period', labelKey: 'period' },
      { key: 'section', labelKey: 'section' },
      { key: 'grossTaxable', labelKey: 'grossTaxable', format: 'currency' },
      { key: 'tdsAmount', labelKey: 'tdsAmount', format: 'currency' },
      { key: 'createdAt', labelKey: 'createdAt', format: 'date' },
    ],
    query: vendorTdsCertificate,
    exportQuery: createOffsetExportQuery(vendorTdsCertificate),
  },
  {
    type: 'vendor-payout-statement',
    statusFilter: PAYOUT_STATUS_VALUES,
    labelKey: 'reportVendorPayoutStatement',
    audience: 'vendor_owner',
    permissions: [PERMISSIONS.PAYOUT_VIEW],
    vendorScoped: true,
    financial: true,
    columns: [
      { key: 'grossAmount', labelKey: 'payoutGross', format: 'currency' },
      { key: 'tdsAmount', labelKey: 'tdsAmount', format: 'currency' },
      { key: 'commissionGstAmount', labelKey: 'commissionGst', format: 'currency' },
      { key: 'adjustmentAmount', labelKey: 'payoutAdjustments', format: 'currency' },
      { key: 'amount', labelKey: 'amount', format: 'currency' },
      { key: 'status', labelKey: 'status' },
      { key: 'periodStart', labelKey: 'periodStart', format: 'date' },
      { key: 'periodEnd', labelKey: 'periodEnd', format: 'date' },
      { key: 'paidAt', labelKey: 'paidAt', format: 'date' },
    ],
    query: vendorPayoutStatement,
    exportQuery: vendorPayoutStatementExport,
  },
  {
    type: 'vendor-commission-deducted',
    labelKey: 'reportVendorCommissionDeducted',
    audience: 'vendor_owner',
    permissions: [PERMISSIONS.PAYOUT_VIEW],
    vendorScoped: true,
    financial: true,
    columns: [
      { key: 'status', labelKey: 'status' },
      { key: 'saleAmount', labelKey: 'saleAmount', format: 'currency' },
      { key: 'commissionRate', labelKey: 'commissionRate', format: 'number' },
      { key: 'commissionAmount', labelKey: 'commissionAmount', format: 'currency' },
      { key: 'tcsAmount', labelKey: 'tcsAmount', format: 'currency' },
      { key: 'netPayout', labelKey: 'netPayout', format: 'currency' },
      { key: 'createdAt', labelKey: 'createdAt', format: 'date' },
    ],
    query: vendorCommissionDeducted,
    exportQuery: vendorCommissionDeductedExport,
  },
  {
    type: 'vendor-discount-cost',
    labelKey: 'reportVendorDiscountCost',
    audience: 'vendor_owner',
    permissions: [PERMISSIONS.PAYOUT_VIEW],
    vendorScoped: true,
    financial: true,
    columns: [
      { key: 'vendorDiscount', labelKey: 'vendorDiscount', format: 'currency' },
      { key: 'platformDiscount', labelKey: 'platformDiscount', format: 'currency' },
      { key: 'discountAmount', labelKey: 'discountAmount', format: 'currency' },
      { key: 'createdAt', labelKey: 'createdAt', format: 'date' },
    ],
    query: vendorDiscountCost,
    exportQuery: createOffsetExportQuery(vendorDiscountCost),
  },
  {
    type: 'vendor-return-refund',
    statusFilter: RETURN_STATUS_VALUES,
    labelKey: 'reportVendorReturnRefund',
    audience: 'vendor_owner',
    permissions: [PERMISSIONS.PAYOUT_VIEW],
    vendorScoped: true,
    financial: true,
    columns: [
      { key: 'reasonCode', labelKey: 'reasonCode' },
      { key: 'status', labelKey: 'status' },
      { key: 'refundAmount', labelKey: 'refundAmount', format: 'currency' },
      { key: 'turnaroundHours', labelKey: 'turnaroundHours', format: 'number' },
      { key: 'createdAt', labelKey: 'createdAt', format: 'date' },
      { key: 'resolvedAt', labelKey: 'resolvedAt', format: 'date' },
    ],
    query: vendorReturnRefund,
    exportQuery: vendorReturnRefundExport,
  },
  {
    type: 'vendor-inventory',
    statusFilter: PRODUCT_STATUS_VALUES,
    labelKey: 'reportVendorInventory',
    audience: 'vendor_owner',
    permissions: [PERMISSIONS.PAYOUT_VIEW],
    vendorScoped: true,
    financial: false,
    currentOnly: true,
    columns: [
      { key: 'sku', labelKey: 'sku' },
      { key: 'productName', labelKey: 'productName' },
      { key: 'stock', labelKey: 'stock', format: 'number' },
      { key: 'lowStockAt', labelKey: 'lowStockAt', format: 'number' },
      { key: 'isLowStock', labelKey: 'isLowStock', format: 'boolean' },
      { key: 'price', labelKey: 'price', format: 'currency' },
      { key: 'valuation', labelKey: 'valuation', format: 'currency' },
    ],
    query: vendorInventory,
    exportQuery: createOffsetExportQuery(vendorInventory),
  },
  {
    type: 'vendor-fulfillment-sla',
    statusFilter: ORDER_STATUS_VALUES,
    labelKey: 'reportVendorFulfillmentSla',
    audience: 'vendor_owner',
    permissions: [PERMISSIONS.PAYOUT_VIEW],
    vendorScoped: true,
    financial: false,
    columns: [
      { key: 'status', labelKey: 'status' },
      { key: 'createdAt', labelKey: 'createdAt', format: 'date' },
      { key: 'deliveredAt', labelKey: 'deliveredAt', format: 'date' },
      { key: 'hoursToDeliver', labelKey: 'hoursToDeliver', format: 'number' },
    ],
    query: vendorFulfillmentSla,
    exportQuery: vendorFulfillmentSlaExport,
  },
];
