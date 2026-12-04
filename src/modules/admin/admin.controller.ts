import { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { adminService } from './admin.service';
import { AdminAnalyticsQuerySchema } from './admin.dto';
import { normalizeAnalyticsQuery, sendAnalyticsExport } from './analyticsHttp';

export const getDashboard = asyncHandler(async (_req: Request, res: Response) => {
  res.json(ok(await adminService.getDashboardMetrics()));
});

export const getPlatformAnalytics = asyncHandler(async (req: Request, res: Response) => {
  const query = normalizeAnalyticsQuery(AdminAnalyticsQuerySchema.parse(req.query));
  res.json(ok(await adminService.getPlatformAnalytics(query)));
});

export const exportPlatformAnalytics = asyncHandler(async (req: Request, res: Response) => {
  await sendAnalyticsExport(req, res, 'platform');
});
