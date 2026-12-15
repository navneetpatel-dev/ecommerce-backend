import type { PermissionKey } from '@core/permissions/permissionKeys';

export type ReportAudience =
  | 'admin_finance'
  | 'admin_ops'
  | 'admin_catalog'
  | 'vendor_owner'
  | 'customer';

export type ReportColumnFormat = 'string' | 'number' | 'currency' | 'points' | 'date' | 'percent' | 'boolean';

export type ReportColumn = {
  key: string;
  /** Key into REPORT_COLUMN_LABELS (BE) / LABELS (FE). */
  labelKey: string;
  format?: ReportColumnFormat;
};

export type ReportFilters = {
  from: Date;
  to: Date;
  vendorId?: string | null;
  categoryId?: string | null;
  status?: string | null;
  paymentMethod?: string | null;
  sortBy?: 'revenue' | 'units';
  bornBy?: string | null;
  entityType?: string | null;
  actor?: string | null;
  page?: number;
  limit?: number;
  /** Hard-scoped vendor id from auth (vendor roles). */
  scopedVendorId?: string | null;
  /** Authenticated user id (customer reports). */
  userId?: string | null;
  /** @internal — skip COUNT during export pagination when total is known. */
  _exportSkipCount?: boolean;
  _exportKnownTotal?: number;
};

export type ReportQueryResult = {
  rows: Record<string, unknown>[];
  total: number;
  meta?: Record<string, unknown>;
};

export type ReportExportPage = {
  rows: Record<string, unknown>[];
  nextCursor: { values: unknown[] } | null;
};

export type ReportDefinition = {
  type: string;
  labelKey: string;
  audience: ReportAudience;
  /** Caller needs ANY of these permissions (SUPER_ADMIN always allowed). Empty = authenticated only. */
  permissions: PermissionKey[];
  /** When true, engine forces filters.vendorId = scopedVendorId. */
  vendorScoped: boolean;
  /** Money reports (grouped separately in the scheduled digest settings). */
  financial: boolean;
  /** Shows things as they are now: the chosen dates do not narrow it. */
  currentOnly?: boolean;
  /** Canonical status values accepted by this query, or a free-text audit action. */
  statusFilter?: readonly string[] | 'action';
  columns: ReportColumn[];
  query: (filters: ReportFilters) => Promise<ReportQueryResult>;
  /** Optional keyset/stream page for large exports (avoids deep OFFSET). */
  exportQuery?: (
    filters: ReportFilters,
    cursor: { values: unknown[] } | null,
    limit: number,
  ) => Promise<ReportExportPage>;
};

export const REPORT_EXPORT_PAGE_SIZE = 2_000;
