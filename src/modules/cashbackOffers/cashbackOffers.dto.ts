import { inclusiveReportFrom, inclusiveReportTo } from '@modules/reports/engine/queryHelpers';
import { z } from 'zod';
import { PAYMENT_METHOD_VALUES } from '@core/constants/statuses';

const optionalQueryBoolean = z.preprocess(
  (value) => (typeof value === 'boolean' ? String(value) : value),
  z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => (value === undefined ? undefined : value === 'true')),
);

const money = (label: string) =>
  z.coerce
    .number({ error: (issue) => (issue.input === undefined ? undefined : `${label} must be a number`) })
    .finite()
    .min(0, `${label} cannot be negative`)
    .max(10_000_000);

const offerDate = (message: string) =>
  z.union([
    z.date(),
    z.iso.datetime({ offset: true }).transform((value) => new Date(value)),
    z.iso.date().transform((value) => new Date(value)),
  ], { error: message });

const CashbackOfferFields = z.object({
  name: z.string().trim().min(3, 'Name the offer (at least 3 characters)').max(120),
  percent: z.coerce
    .number({ error: (issue) => (issue.input === undefined ? undefined : 'Percent must be a number') })
    .gt(0, 'Percent must be more than 0')
    .max(100, 'Percent cannot be more than 100'),
  maxCashback: money('Maximum cashback').positive('Maximum cashback must be more than 0').nullable().optional(),
  minOrderValue: money('Minimum order value').default(0),
  categoryIds: z.array(z.string().uuid()).max(50).default([]),
  paymentMethods: z.array(z.enum(PAYMENT_METHOD_VALUES)).max(PAYMENT_METHOD_VALUES.length).default([]),
  startsAt: offerDate('Choose a valid start date and time').optional(),
  endsAt: offerDate('Choose a valid end date and time').nullable().optional(),
  isActive: z.boolean().default(true),
});

export const CreateCashbackOfferSchema = CashbackOfferFields;
export type CreateCashbackOfferRequest = z.infer<typeof CreateCashbackOfferSchema>;

/** Every field optional; omitted fields keep their stored value (the merged offer is re-checked). */
export const UpdateCashbackOfferSchema = CashbackOfferFields.partial()
  .extend({
    minOrderValue: money('Minimum order value').optional(),
    categoryIds: z.array(z.string().uuid()).max(50).optional(),
    paymentMethods: z.array(z.enum(PAYMENT_METHOD_VALUES)).optional(),
    isActive: z.boolean().optional(),
  });
export type UpdateCashbackOfferRequest = z.infer<typeof UpdateCashbackOfferSchema>;

export const CashbackOfferListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(120).optional(),
  isActive: optionalQueryBoolean,
  state: z.enum(['LIVE', 'SCHEDULED', 'ENDED', 'OFF']).optional(),
  paymentMethod: z.enum(PAYMENT_METHOD_VALUES).optional(),
  startsFrom: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportFrom(value) : undefined)),
  endsTo: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportTo(value) : undefined)),
});
export type CashbackOfferListQuery = z.infer<typeof CashbackOfferListQuerySchema>;
