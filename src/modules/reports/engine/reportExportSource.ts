import { getReportDefinition } from './reportRegistry';
import { resolveReportColumnLabel } from '../reports.constants';
import { assertReportRange } from './queryHelpers';
import { createReportRowIterator, countReportRows } from './export/ReportRowIterator';
import { assertActorMayRunReport, assertReportStatus, resolveFiltersForActor } from './reportEngine.helpers';
import { documentKeyToPdfTitle } from '@core/export/exportFilenames';
import type { ExportSource, ExportActor } from '@core/export';
import { registerExportDomain } from '@core/export';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { ERROR_MESSAGES } from '@core/constants/errors';
import type { ReportFilters } from './types';
import type { ReportActor } from './reportEngine.types';

/** Export jobs accept a generic filter bag, so validate report dates before querying. */
function toReportFilters(raw: Record<string, unknown>): ReportFilters {
  const from = new Date(String(raw.from));
  const to = new Date(String(raw.to));
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new ValidationError(ERROR_MESSAGES.REPORT_DATES_REQUIRED);
  }
  return {
    from,
    to,
    vendorId: (raw.vendorId as string | null) ?? null,
    categoryId: (raw.categoryId as string | null) ?? null,
    status: (raw.status as string | null) ?? null,
    bornBy: (raw.bornBy as string | null) ?? null,
  };
}

export async function resolveReportExportSource(
  actor: ExportActor,
  reportType: string,
  rawFilters: Record<string, unknown>,
): Promise<ExportSource> {
  const def = getReportDefinition(reportType);
  if (!def) throw new NotFoundError(ERROR_MESSAGES.REPORT_NOT_FOUND);
  assertActorMayRunReport(actor as ReportActor, def);

  const parsed = toReportFilters(rawFilters);
  assertReportRange(parsed);
  assertReportStatus(parsed.status, def.statusFilter);
  const filters = resolveFiltersForActor(actor as ReportActor, parsed, def.vendorScoped);
  if (def.audience === 'customer') filters.userId = actor.id;

  return {
    title: documentKeyToPdfTitle(def.type),
    columns: def.columns.map((col) => ({
      key: col.key,
      label: resolveReportColumnLabel(col.labelKey),
      format: col.format,
    })),
    estimateTotal: () => countReportRows(def, filters).catch(() => null),
    rows: () => createReportRowIterator(def, filters),
  };
}

/** Registered once at module load — see reports.routes.ts import below. */
registerExportDomain('report', resolveReportExportSource);
