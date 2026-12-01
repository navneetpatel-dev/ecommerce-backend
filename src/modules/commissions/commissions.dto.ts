import { z } from 'zod';
import { COMMISSION_STATUS } from '@core/constants/statuses';
import { pageLimitQuerySchema } from '@core/http/pagination';
import { inclusiveReportFrom, inclusiveReportTo } from '@modules/reports/engine/queryHelpers';

const COMMISSION_STATUS_VALUES = [
  COMMISSION_STATUS.PENDING,
  COMMISSION_STATUS.SETTLED,
  COMMISSION_STATUS.CLAWED_BACK,
] as const;

export const CommissionListQuerySchema = pageLimitQuerySchema.extend({
  search: z.string().trim().max(120).optional(),
  status: z.enum(COMMISSION_STATUS_VALUES).optional(),
  vendorId: z.string().uuid().optional(),
  from: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportFrom(value) : undefined)),
  to: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportTo(value) : undefined)),
});

export const CommissionInvoiceListQuerySchema = pageLimitQuerySchema.extend({
  search: z.string().trim().max(120).optional(),
  vendorId: z.string().uuid().optional(),
  from: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportFrom(value) : undefined)),
  to: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportTo(value) : undefined)),
});

export type CommissionListQuery = z.infer<typeof CommissionListQuerySchema>;
export type CommissionInvoiceListQuery = z.infer<typeof CommissionInvoiceListQuerySchema>;
