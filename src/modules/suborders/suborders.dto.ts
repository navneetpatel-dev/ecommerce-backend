import { z } from 'zod';
import { ORDER_STATUS_VALUES } from '@core/constants/statuses';
import { GetOrdersQuerySchema } from '@modules/orders/orders.dto';

export const UpdateSubOrderStatusSchema = z.object({
  status: z.enum(ORDER_STATUS_VALUES),
  trackingId: z.string().trim().min(1, 'Tracking ID is required').max(120, 'Tracking ID must be at most 120 characters').optional(),
  cancellationReason: z.string().trim().max(500, 'Cancellation reason must be at most 500 characters').optional(),
});

export type UpdateSubOrderStatusRequest = z.infer<typeof UpdateSubOrderStatusSchema>;

export const GetSubOrdersQuerySchema = GetOrdersQuerySchema.pick({
  paymentStatus: true,
  paymentMethod: true,
  createdFrom: true,
  createdTo: true,
}).extend({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  status: z.enum(ORDER_STATUS_VALUES).optional(),
  search: z.string().trim().max(120, 'Search query must be at most 120 characters').optional(),
  vendorId: z.string().uuid().optional(),
  /** Parts still waiting to be shipped or cancelled; ignored when a status is named. */
  open: z.enum(['true']).optional(),
});

export type GetSubOrdersQuery = z.infer<typeof GetSubOrdersQuerySchema>;

