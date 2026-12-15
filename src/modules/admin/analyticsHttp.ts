import type { Request, Response } from 'express';
import { sendDownload } from '@core/http/sendDownload';
import { buildReportEngineExportFilename } from '@core/export/exportFilenames';
import { resolvePermissionsForUser } from '@middleware/rbac.middleware';
import { roleNameOf } from '@utils/userRole';
import { reportEngine, type ReportActor } from '@modules/reports/engine/reportEngine';
import { assertReportRange } from '@modules/reports/engine/queryHelpers';
import type { PermissionKey } from '@core/permissions/permissionKeys';
import { istDateString } from '@modules/pricing/istCalendar';
import { AnalyticsExportSchema, type AdminAnalyticsQuery } from './admin.dto';
import { platformAnalyticsWindow } from './platformAnalyticsWindow';

function resolveAnalyticsDates(from?: Date, to?: Date) {
  const window = platformAnalyticsWindow(to);
  const range = { from: from ?? window.start, to: to ?? new Date(window.end.getTime() - 1) };
  assertReportRange(range);
  return range;
}

export function normalizeAnalyticsQuery(query: AdminAnalyticsQuery) {
  return query.from || query.to ? { ...query, ...resolveAnalyticsDates(query.from, query.to) } : query;
}

async function analyticsActor(req: Request): Promise<ReportActor> {
  const user = req.user!;
  const roleName = user.role?.name ?? roleNameOf(user);
  const permissions = (await resolvePermissionsForUser({
    roleId: user.roleId,
    role: { name: roleName },
  })) as PermissionKey[];
  return {
    id: user.id,
    vendorId: user.vendorId ?? null,
    roleName,
    permissions,
  };
}

export async function sendAnalyticsExport(req: Request, res: Response, scope: 'platform' | 'vendor') {
  const { format, from, to, vendorId, categoryId, orderStatus, paymentMethod, sortBy } =
    AnalyticsExportSchema.parse(req.query);
  const range = resolveAnalyticsDates(from, to);
  const actor = await analyticsActor(req);
  const reportType = scope === 'vendor' ? 'vendor-analytics' : 'platform-analytics';
  const result = await reportEngine.runExportDirect(
    actor,
    reportType,
    { ...range, vendorId, categoryId, status: orderStatus, paymentMethod, sortBy },
    format,
  );
  sendDownload(res, {
    ...result,
    filename: buildReportEngineExportFilename(reportType, istDateString(range.from), istDateString(range.to), format),
  });
}
