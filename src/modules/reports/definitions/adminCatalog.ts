import { Op } from 'sequelize';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { Product } from '@database/models/product.model';
import { Category } from '@database/models/category.model';
import { Vendor } from '@database/models/vendor.model';
import { categorySubtreeSql } from '@core/catalog/categoryTree';
import type { ReportDefinition, ReportFilters } from '../engine/types';
import { createOffsetExportQuery } from '../engine/export/createOffsetExportQuery';
import {
  assertReportRange, fromPaise, pagedFindAndCount,
  pagedSqlQuery, dateBetween, REPORTABLE_ORDER_SQL,
} from '../engine/queryHelpers';
import { sqlFrozenPaise, sqlLineSubtotalPaise } from '@modules/pricing/frozenMoneySql';
import { ORDER_STATUS, PRODUCT_STATUS_VALUES, REVIEW_STATUS_VALUES } from '@core/constants/statuses';

function resolveVendorId(filters: ReportFilters): string | null {
  return filters.scopedVendorId ?? filters.vendorId ?? null;
}

function hoursBetween(from: Date, to: Date): number {
  return Math.round(((to.getTime() - from.getTime()) / 3_600_000) * 100) / 100;
}

// Sales reports go by the category each line was sold under (frozen on the line; lines
// without one: the product's current category).
const SOLD_CATEGORY_SQL = 'COALESCE(oi."categoryId", p."categoryId")';
// Net sales: after discounts, excluding GST. GMV: before discounts (the dashboards' figure).
const TAXABLE_PAISE_SQL = sqlFrozenPaise('oi', 'taxableAmountPaise');
const GMV_PAISE_SQL = sqlLineSubtotalPaise('oi');
// A cancelled or RTO'd (RETURNED) part was refunded: not a sale.
const STANDING_PART_SQL = `so.status NOT IN ('${ORDER_STATUS.CANCELLED}', '${ORDER_STATUS.RETURNED}')`;

async function productPerformance(filters: ReportFilters) {
  assertReportRange(filters);
  const vendorId = resolveVendorId(filters);
  const replacements: Record<string, unknown> = {
    from: filters.from,
    to: filters.to,
  };
  if (vendorId) replacements.vendorId = vendorId;
  if (filters.categoryId) replacements.categoryId = filters.categoryId;

  const selectSql = `
    SELECT
      p.id AS "productId",
      p.name AS "productName",
      COALESCE(MAX(c.name), '—') AS "categoryName",
      SUM(oi.quantity)::int AS qty,
      SUM(${GMV_PAISE_SQL})::bigint AS "gmvPaise",
      SUM(${TAXABLE_PAISE_SQL})::bigint AS "netSalesPaise"
    FROM order_items oi
    INNER JOIN sub_orders so
      ON so.id = oi."subOrderId"
      AND so."deletedAt" IS NULL
    INNER JOIN orders o
      ON o.id = so."orderId"
      AND o."deletedAt" IS NULL
    -- Sales stay counted once a product is deleted (soft-deleted rows remain).
    INNER JOIN product_variants pv
      ON pv.id = oi."variantId"
    INNER JOIN products p
      ON p.id = pv."productId"
    LEFT JOIN categories c
      ON c.id = ${SOLD_CATEGORY_SQL}
      AND c."deletedAt" IS NULL
    WHERE oi."deletedAt" IS NULL
      AND o."createdAt" BETWEEN :from AND :to
      AND ${REPORTABLE_ORDER_SQL}
      AND ${STANDING_PART_SQL}
      ${vendorId ? 'AND so."vendorId" = :vendorId' : ''}
      ${filters.categoryId ? `AND ${SOLD_CATEGORY_SQL} IN ${categorySubtreeSql(':categoryId')}` : ''}
    GROUP BY p.id, p.name, ${SOLD_CATEGORY_SQL}
  `;

  return pagedSqlQuery({
    selectSql,
    orderBySql: `"gmvPaise" DESC, "productId" ASC, "categoryName" ASC`,
    replacements,
    filters,
    mapRow: (row) => ({
      productId: row.productId,
      productName: row.productName,
      categoryName: row.categoryName,
      qty: Number(row.qty ?? 0),
      gmv: fromPaise(Number(row.gmvPaise ?? 0)),
      netSales: fromPaise(Number(row.netSalesPaise ?? 0)),
    }),
  });
}

async function categoryPerformance(filters: ReportFilters) {
  assertReportRange(filters);
  const vendorId = resolveVendorId(filters);
  const replacements: Record<string, unknown> = {
    from: filters.from,
    to: filters.to,
  };
  if (vendorId) replacements.vendorId = vendorId;
  if (filters.categoryId) replacements.categoryId = filters.categoryId;

  const selectSql = `
    SELECT
      COALESCE(oi."categoryId", p."categoryId") AS "categoryId",
      COALESCE(MAX(c.name), (COALESCE(oi."categoryId", p."categoryId"))::text) AS "categoryName",
      SUM(oi.quantity)::int AS qty,
      SUM(${GMV_PAISE_SQL})::bigint AS "gmvPaise",
      SUM(${TAXABLE_PAISE_SQL})::bigint AS "netSalesPaise"
    FROM order_items oi
    INNER JOIN sub_orders so
      ON so.id = oi."subOrderId"
      AND so."deletedAt" IS NULL
    INNER JOIN orders o
      ON o.id = so."orderId"
      AND o."deletedAt" IS NULL
    -- Sales stay counted once a product is deleted (soft-deleted rows remain).
    INNER JOIN product_variants pv
      ON pv.id = oi."variantId"
    INNER JOIN products p
      ON p.id = pv."productId"
    LEFT JOIN categories c
      ON c.id = COALESCE(oi."categoryId", p."categoryId")
      AND c."deletedAt" IS NULL
    WHERE oi."deletedAt" IS NULL
      AND o."createdAt" BETWEEN :from AND :to
      AND ${REPORTABLE_ORDER_SQL}
      AND ${STANDING_PART_SQL}
      ${vendorId ? 'AND so."vendorId" = :vendorId' : ''}
      ${filters.categoryId ? `AND ${SOLD_CATEGORY_SQL} IN ${categorySubtreeSql(':categoryId')}` : ''}
    GROUP BY COALESCE(oi."categoryId", p."categoryId")
  `;

  return pagedSqlQuery({
    selectSql,
    orderBySql: `"gmvPaise" DESC, "categoryId" ASC NULLS LAST`,
    replacements,
    filters,
    mapRow: (row) => ({
      categoryId: row.categoryId,
      categoryName: row.categoryName,
      qty: Number(row.qty ?? 0),
      gmv: fromPaise(Number(row.gmvPaise ?? 0)),
      netSales: fromPaise(Number(row.netSalesPaise ?? 0)),
    }),
  });
}

async function productApprovalTat(filters: ReportFilters) {
  assertReportRange(filters);
  const vendorId = resolveVendorId(filters);
  const where: Record<string, unknown> = {
    [Op.or]: [
      { submittedAt: dateBetween(filters.from, filters.to) },
      { reviewedAt: dateBetween(filters.from, filters.to) },
    ],
  };
  if (vendorId) where.vendorId = vendorId;
  if (filters.status) where.status = filters.status;

  const { rows, total } = await pagedFindAndCount(
    Product,
    {
      where,
      include: [
        { model: Category, attributes: ['id', 'name'], required: false },
        { model: Vendor, as: 'vendor', attributes: ['id', 'businessName'], required: false },
      ],
      order: [['submittedAt', 'DESC NULLS LAST'], ['id', 'ASC']],
    },
    filters,
  );

  return {
    rows: rows.map((p) => {
      const { submittedAt = null, reviewedAt: decidedAt = null } = p;
      const timed = submittedAt && decidedAt && decidedAt >= submittedAt;
      const joined = p as Product & { vendor?: Vendor; Category?: Category };
      return {
        productName: p.name,
        vendorName: joined.vendor?.businessName ?? '—',
        categoryName: joined.Category?.name ?? '—',
        status: p.status,
        submittedAt,
        decidedAt,
        turnaroundHours: timed ? hoursBetween(submittedAt, decidedAt) : null,
      };
    }),
    total,
  };
}

async function reviewRatingSummary(filters: ReportFilters) {
  assertReportRange(filters);
  const vendorId = resolveVendorId(filters);
  const replacements: Record<string, unknown> = {
    from: filters.from,
    to: filters.to,
  };
  if (filters.status) replacements.status = filters.status;
  if (filters.categoryId) replacements.categoryId = filters.categoryId;
  if (vendorId) replacements.vendorId = vendorId;

  const selectSql = `
    SELECT
      p.id AS "productId",
      p.name AS "productName",
      ROUND(AVG(r.rating)::numeric, 2) AS "avgRating",
      COUNT(*)::int AS "reviewCount",
      SUM(CASE WHEN r.status = 'APPROVED' THEN 1 ELSE 0 END)::int AS "approvedCount",
      SUM(CASE WHEN r.status = 'PENDING' THEN 1 ELSE 0 END)::int AS "pendingCount",
      SUM(CASE WHEN r.status = 'REJECTED' THEN 1 ELSE 0 END)::int AS "rejectedCount"
    FROM reviews r
    INNER JOIN products p
      ON p.id = r."productId"
      AND p."deletedAt" IS NULL
    WHERE r."deletedAt" IS NULL
      AND r."createdAt" BETWEEN :from AND :to
      ${filters.status ? 'AND r.status = :status' : ''}
      ${filters.categoryId ? `AND p."categoryId" IN ${categorySubtreeSql(':categoryId')}` : ''}
      ${vendorId ? 'AND p."vendorId" = :vendorId' : ''}
    GROUP BY p.id, p.name
  `;

  return pagedSqlQuery({
    selectSql,
    orderBySql: `"reviewCount" DESC, "productId" ASC`,
    replacements,
    filters,
    mapRow: (row) => ({
      productId: row.productId,
      productName: row.productName,
      avgRating: Number(row.avgRating ?? 0),
      reviewCount: Number(row.reviewCount ?? 0),
      approvedCount: Number(row.approvedCount ?? 0),
      pendingCount: Number(row.pendingCount ?? 0),
      rejectedCount: Number(row.rejectedCount ?? 0),
    }),
  });
}

export const adminCatalogReports: ReportDefinition[] = [
  {
    type: 'product-performance',
    labelKey: 'reportProductPerformance',
    audience: 'admin_catalog',
    permissions: [PERMISSIONS.PRODUCT_MANAGE],
    vendorScoped: false,
    financial: false,
    columns: [
      { key: 'productName', labelKey: 'productName' },
      { key: 'categoryName', labelKey: 'categoryName' },
      { key: 'qty', labelKey: 'qty', format: 'number' },
      { key: 'gmv', labelKey: 'gmv', format: 'currency' },
      { key: 'netSales', labelKey: 'netSales', format: 'currency' },
    ],
    query: productPerformance,
    exportQuery: createOffsetExportQuery(productPerformance),
  },
  {
    type: 'category-performance',
    labelKey: 'reportCategoryPerformance',
    audience: 'admin_catalog',
    permissions: [PERMISSIONS.CATEGORY_MANAGE],
    vendorScoped: false,
    financial: false,
    columns: [
      { key: 'categoryName', labelKey: 'categoryName' },
      { key: 'qty', labelKey: 'qty', format: 'number' },
      { key: 'gmv', labelKey: 'gmv', format: 'currency' },
      { key: 'netSales', labelKey: 'netSales', format: 'currency' },
    ],
    query: categoryPerformance,
    exportQuery: createOffsetExportQuery(categoryPerformance),
  },
  {
    type: 'product-approval-tat',
    statusFilter: PRODUCT_STATUS_VALUES,
    labelKey: 'reportProductApprovalTat',
    audience: 'admin_catalog',
    permissions: [PERMISSIONS.PRODUCT_APPROVE],
    vendorScoped: false,
    financial: false,
    columns: [
      { key: 'productName', labelKey: 'productName' },
      { key: 'vendorName', labelKey: 'vendorName' },
      { key: 'categoryName', labelKey: 'categoryName' },
      { key: 'status', labelKey: 'status' },
      { key: 'submittedAt', labelKey: 'submittedAt', format: 'date' },
      { key: 'decidedAt', labelKey: 'decidedAt', format: 'date' },
      { key: 'turnaroundHours', labelKey: 'turnaroundHours', format: 'number' },
    ],
    query: productApprovalTat,
    exportQuery: createOffsetExportQuery(productApprovalTat),
  },
  {
    type: 'review-rating-summary',
    statusFilter: REVIEW_STATUS_VALUES,
    labelKey: 'reportReviewRatingSummary',
    audience: 'admin_catalog',
    permissions: [PERMISSIONS.REVIEW_MODERATE],
    vendorScoped: false,
    financial: false,
    columns: [
      { key: 'productName', labelKey: 'productName' },
      { key: 'avgRating', labelKey: 'avgRating', format: 'number' },
      { key: 'reviewCount', labelKey: 'reviewCount', format: 'number' },
      { key: 'approvedCount', labelKey: 'approvedCount', format: 'number' },
      { key: 'pendingCount', labelKey: 'pendingCount', format: 'number' },
      { key: 'rejectedCount', labelKey: 'rejectedCount', format: 'number' },
    ],
    query: reviewRatingSummary,
    exportQuery: createOffsetExportQuery(reviewRatingSummary),
  },
];