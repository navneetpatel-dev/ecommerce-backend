import { z } from 'zod';
import { PAYOUT_STATUS_VALUES } from '@core/constants/statuses';
import { pageLimitQuerySchema } from '@core/http/pagination';
import { inclusiveReportFrom, inclusiveReportTo } from '@modules/reports/engine/queryHelpers';

export const PAYOUT_PAYMENT_METHOD_VALUES = [
  'NEFT',
  'IMPS',
  'UPI',
  'RTGS',
  'CHEQUE',
  'CASH',
  'OTHER',
] as const;

export const MarkPayoutPaidSchema = z.object({
  paymentMethod: z.enum(PAYOUT_PAYMENT_METHOD_VALUES),
  paymentReferenceNumber: z.string().trim().min(1).max(120),
  paidAt: z.coerce.date().max(new Date(), 'Paid date cannot be in the future').optional(),
  proofOfPaymentUrl: z.string().url().optional(),
  remarks: z.string().trim().max(2000).optional(),
});

export const MarkPayoutFailedSchema = z.object({
  reason: z.string().trim().min(1).max(2000),
});

export const PayoutListQuerySchema = pageLimitQuerySchema.extend({
  search: z.string().trim().max(120).optional(),
  status: z.enum(PAYOUT_STATUS_VALUES).optional(),
  paymentMethod: z.enum(PAYOUT_PAYMENT_METHOD_VALUES).optional(),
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

export type PayoutListQuery = z.infer<typeof PayoutListQuerySchema>;
export type MarkPayoutPaidRequest = z.infer<typeof MarkPayoutPaidSchema>;
export type MarkPayoutFailedRequest = z.infer<typeof MarkPayoutFailedSchema>;
