// Orders module - Order creation and management
import { inclusiveReportFrom, inclusiveReportTo } from '@modules/reports/engine/queryHelpers';
import { z } from 'zod';
import { ORDER_STATUS_VALUES } from '@core/constants/statuses';
import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '@core/constants/http';

export const UpdateOrderStatusSchema = z.object({
  status: z.enum(ORDER_STATUS_VALUES),
});

export const GetOrdersQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  status: z.enum(ORDER_STATUS_VALUES).optional(),
  paymentStatus: z.enum(['PENDING', 'PAID', 'FAILED', 'REFUNDED']).optional(),
  paymentMethod: z.enum(['RAZORPAY', 'COD', 'WALLET']).optional(),
  createdFrom: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportFrom(value) : undefined)),
  createdTo: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportTo(value) : undefined)),
  search: z.string().trim().max(120, 'Search query must be at most 120 characters').optional(),
  /** Admin-only: filter orders belonging to a specific user (e.g. admin user detail page). Ignored for non-admin callers. */
  userId: z.string().uuid().optional(),
});

export type UpdateOrderStatusRequest = z.infer<typeof UpdateOrderStatusSchema>;
export type GetOrdersQuery = z.infer<typeof GetOrdersQuerySchema>;
