import { z } from 'zod';
import { pageLimitQuerySchema } from '@core/http/pagination';

const searchText = z.string().trim().max(120).optional();
const calendarDate = z.iso.date().optional();

export const zoneCoverageQuerySchema = pageLimitQuerySchema.extend({
  search: searchText,
  id: z.uuid().optional(),
  sort: z.enum(['name', 'nameDesc', 'newest']).optional(),
  state: searchText,
  pin: z.string().trim().regex(/^\d{1,6}$/).optional(),
  coverage: z.enum(['STATE', 'PIN', 'BOTH', 'UNCONFIGURED']).optional(),
});

const shipmentQueueQuerySchema = pageLimitQuerySchema.extend({
  limit: pageLimitQuerySchema.shape.limit.default(100),
  search: searchText,
  carrier: searchText,
  vendorId: z.uuid().optional(),
  minAttempts: z.coerce.number().int().nonnegative().optional(),
  sort: z.enum(['oldest', 'newest', 'attempts']).optional(),
  from: calendarDate,
  to: calendarDate,
});

function validDates(query: { from?: string; to?: string }) {
  return !query.from || !query.to || query.from <= query.to;
}

export const rtoQueueQuerySchema = shipmentQueueQuerySchema.extend({
  status: z.enum(['RTO_INITIATED', 'RTO_DELIVERED']).optional(),
  cod: z.enum(['COD', 'PREPAID']).optional(),
  summary: z.literal('1').optional(),
  excludePendingCount: z.literal('1').optional(),
}).refine(validDates, { path: ['to'], message: 'End date must be on or after the start date' });

export const redeliveryQueueQuerySchema = shipmentQueueQuerySchema.extend({
  status: z.enum(['FAILED', 'IN_TRANSIT']).optional(),
  window: z.enum(['MORNING', 'AFTERNOON', 'EVENING']).optional(),
}).refine(validDates, { path: ['to'], message: 'End date must be on or after the start date' });

export type ZoneCoverageQuery = z.infer<typeof zoneCoverageQuerySchema>;
export type RtoQueueQuery = z.infer<typeof rtoQueueQuerySchema>;
export type RedeliveryQueueQuery = z.infer<typeof redeliveryQueueQuerySchema>;

export const shippingRatesPageQuerySchema = pageLimitQuerySchema.extend({
  search: searchText,
  zoneId: z.uuid().optional(),
  vendorId: z.uuid().optional(),
  method: z.enum(['STANDARD', 'EXPRESS']).optional(),
  weight: z.coerce.number().int().nonnegative().optional(),
  minPrice: z.coerce.number().nonnegative().optional(),
  maxPrice: z.coerce.number().nonnegative().optional(),
  maxDays: z.coerce.number().int().nonnegative().optional(),
  scope: z.enum(['platform', 'vendor']).optional(),
  freeShipping: z.enum(['configured', 'unconfigured']).optional(),
  band: z.enum(['valid', 'invalid']).optional(),
  sort: z.enum(['newest', 'price', 'priceDesc', 'days', 'weight']).optional(),
}).refine(({ minPrice, maxPrice }) => minPrice == null || maxPrice == null || minPrice <= maxPrice, {
  path: ['maxPrice'], message: 'Maximum rate must be at least the minimum rate',
});

export type ShippingRatesPageQuery = z.infer<typeof shippingRatesPageQuerySchema>;
