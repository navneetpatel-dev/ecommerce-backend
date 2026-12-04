import { z } from 'zod';
import {
  ORDER_STATUS_VALUES,
  PAYMENT_METHOD_VALUES,
  WALLET_PAYMENT_METHOD,
} from '@core/constants/statuses';
import { inclusiveReportFrom, inclusiveReportTo } from '@modules/reports/engine/queryHelpers';

const optionalUuidQuery = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().uuid().optional(),
);

const optionalPaymentMethodQuery = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.enum([...PAYMENT_METHOD_VALUES, WALLET_PAYMENT_METHOD]).optional(),
);

const optionalOrderStatusQuery = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.enum(ORDER_STATUS_VALUES).optional(),
);

const analyticsFilterFields = {
  from: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportFrom(value) : undefined)),
  to: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportTo(value) : undefined)),
  vendorId: optionalUuidQuery,
  categoryId: optionalUuidQuery,
  orderStatus: optionalOrderStatusQuery,
  paymentMethod: optionalPaymentMethodQuery,
  sortBy: z.enum(['revenue', 'units']).optional(),
};

/** Query for GET /admin/analytics/platform. */
export const AdminAnalyticsQuerySchema = z.object(analyticsFilterFields);
export type AdminAnalyticsQuery = z.infer<typeof AdminAnalyticsQuerySchema>;

/** Query for GET /admin/analytics/export (platform analytics export). */
export const AnalyticsExportSchema = z.object({
  ...analyticsFilterFields,
  format: z.enum(['xlsx', 'csv', 'pdf']).default('xlsx'),
});
