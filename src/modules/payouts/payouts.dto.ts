import { z } from 'zod';
import { PAYOUT_STATUS_VALUES } from '@core/constants/statuses';
import { pageLimitQuerySchema } from '@core/http/pagination';
import { inclusiveReportFrom, inclusiveReportTo } from '@modules/reports/engine/queryHelpers';
import { optionalTextField, searchField, textField, urlField, uuidField } from '@core/http/textValidation';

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
  paymentReferenceNumber: textField('Payment reference number', { max: 120 }),
  paidAt: z.coerce.date().refine((date) => date.getTime() <= Date.now(), 'Paid date cannot be in the future').optional(),
  proofOfPaymentUrl: urlField('Proof of payment URL', 255).optional(),
  remarks: optionalTextField('Remarks', 2000),
});

export const MarkPayoutFailedSchema = z.object({
  reason: textField('Reason', { max: 2000 }),
});

export const PayoutListQuerySchema = pageLimitQuerySchema.extend({
  search: searchField(120),
  status: z.enum(PAYOUT_STATUS_VALUES).optional(),
  paymentMethod: z.enum(PAYOUT_PAYMENT_METHOD_VALUES).optional(),
  vendorId: uuidField('vendor ID').optional(),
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
