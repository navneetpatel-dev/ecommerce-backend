import { z } from 'zod';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { pageLimitQuerySchema } from '@core/http/pagination';
import { inclusiveReportFrom, inclusiveReportTo } from './engine/queryHelpers';

export const ReportRangeSchema = z.object({
  from: z.coerce.date().transform(inclusiveReportFrom),
  to: z.coerce.date().transform(inclusiveReportTo),
  format: z.enum(['json', 'xlsx', 'csv', 'pdf']).default('json'),
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(100).optional(),
});

export const WriteOffReportSchema = ReportRangeSchema.extend({
  bornBy: z.enum(['PLATFORM', 'VENDOR']).optional(),
});

const reportRunDate = z.preprocess(
  (value) => value === null || (typeof value === 'string' && !value.trim()) ? undefined : value,
  z.coerce.date({ error: ERROR_MESSAGES.REPORT_DATES_REQUIRED }),
);

export const EngineReportQuerySchema = pageLimitQuerySchema.extend({
  from: reportRunDate.transform(inclusiveReportFrom),
  to: reportRunDate.transform(inclusiveReportTo),
  format: z.enum(['json', 'xlsx', 'csv', 'pdf']).default('json'),
  vendorId: z.string().uuid().optional().nullable(),
  categoryId: z.string().uuid().optional().nullable(),
  status: z.string().trim().max(64).optional().nullable(),
  bornBy: z.enum(['PLATFORM', 'VENDOR']).optional().nullable(),
  entityType: z.string().trim().max(120).optional().nullable(),
  actor: z.string().trim().max(120).optional().nullable(),
});

export const CustomerOrderHistorySchema = pageLimitQuerySchema.extend({
  from: z.coerce.date().transform(inclusiveReportFrom),
  to: z.coerce.date().transform(inclusiveReportTo),
  format: z.enum(['json', 'xlsx', 'csv', 'pdf']).default('json'),
});

export type ReportRangeQuery = z.infer<typeof ReportRangeSchema>;
export type WriteOffReportQuery = z.infer<typeof WriteOffReportSchema>;
export type EngineReportQuery = z.infer<typeof EngineReportQuerySchema>;
