import { inclusiveReportFrom, inclusiveReportTo } from '@modules/reports/engine/queryHelpers';
import { z } from 'zod';
import { RETURN_REASON_VALUES, RETURN_STATUS_VALUES, RETURN_TYPE_VALUES } from '@core/constants/statuses';

export const CreateReturnRequestSchema = z.object({
  orderItemId: z.string().uuid(),
  reasonCode: z.enum(RETURN_REASON_VALUES),
  reason: z.string().trim().min(1, 'Reason is required').max(1000, 'Reason must be at most 1000 characters'),
  type: z.enum(RETURN_TYPE_VALUES).default('REFUND'),
  /** Units to return; omit for full line quantity. */
  returnQuantity: z.number().int().min(1).optional(),
  /** Phase 2 attach — URLs from POST /api/uploads or /bulk (returns/photos). */
  photoUrls: z.array(z.string().trim().max(2048).url()).max(10).optional().default([]),
});

export const TransitionReturnSchema = z.object({
  status: z.enum(RETURN_STATUS_VALUES),
  rejectionReason: z.string().trim().min(3).max(1000).optional(),
});

export const DisputeReturnSchema = z.object({
  reason: z.string().trim().min(3).max(255),
  description: z.string().trim().min(5).max(2000),
  evidenceUrls: z.array(z.string().trim().max(2048).url()).max(10).optional().default([]),
});

export const ResolveReturnDisputeSchema = z.object({
  resolution: z.enum(['UPHELD', 'REJECTED']),
  notes: z.string().trim().min(3).max(2000),
});

export const FailedReturnPickupSchema = z.object({
  outcome: z.enum(['RETRY', 'CLOSE']),
  reason: z.string().trim().min(3).max(1000),
});

export const DispatchReplacementSchema = z.object({
  trackingNumber: z.string().trim().min(1).max(120),
});

export const ListReturnsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  status: z.string().trim().max(64).optional(),
  type: z.enum(RETURN_TYPE_VALUES).optional(),
  reasonCode: z.enum(RETURN_REASON_VALUES).optional(),
  createdFrom: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportFrom(value) : undefined)),
  createdTo: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportTo(value) : undefined)),
  search: z.string().trim().max(120).optional(),
});

export type CreateReturnRequest = z.infer<typeof CreateReturnRequestSchema>;
export type TransitionReturnRequest = z.infer<typeof TransitionReturnSchema>;
export type DisputeReturnRequest = z.infer<typeof DisputeReturnSchema>;
export type ResolveReturnDisputeRequest = z.infer<typeof ResolveReturnDisputeSchema>;
export type ListReturnsQuery = z.infer<typeof ListReturnsQuerySchema>;
