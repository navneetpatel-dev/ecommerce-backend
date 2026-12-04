import { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { sendDownload } from '@core/http/sendDownload';
import { resolvePermissionsForUser } from '@middleware/rbac.middleware';
import { roleNameOf } from '@utils/userRole';
import { reportEngine, type ReportActor } from '@modules/reports/engine/reportEngine';
import { assertReportRange } from '@modules/reports/engine/queryHelpers';
import type { PermissionKey } from '@core/permissions/permissionKeys';
import { adminService } from './admin.service';
import { platformAnalyticsWindow } from './platformAnalyticsWindow';
import { AnalyticsExportSchema } from './admin.dto';

export const getDashboard = asyncHandler(async (_req: Request, res: Response) => {
  res.json(ok(await adminService.getDashboardMetrics()));
});

export const getPlatformAnalytics = asyncHandler(async (_req: Request, res: Response) => {
  res.json(ok(await adminService.getPlatformAnalytics()));
});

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

export const exportPlatformAnalytics = asyncHandler(async (req: Request, res: Response) => {
  const { format, from: fromParam, to: toParam } = AnalyticsExportSchema.parse(req.query);
  const window = platformAnalyticsWindow(toParam);
  const to = toParam ?? new Date(window.to);
  const from = fromParam ?? new Date(window.from);
  assertReportRange({ from, to });
  const actor = await analyticsActor(req);
  const result = await reportEngine.runExportDirect(actor, 'platform-analytics', { from, to }, format);
  sendDownload(res, result);
});
