import { z } from 'zod';
import { ROLE_VALUES } from '@core/constants/statuses';
import { hasBroadcastTarget } from './broadcastTarget';

export const ListNotificationLogsQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  type: z.string().trim().min(1).max(64).optional(),
  channel: z.enum(['EMAIL', 'SMS', 'PUSH']).optional(),
  status: z.enum(['PENDING', 'SENT', 'FAILED', 'BOUNCED', 'COMPLAINED']).optional(),
  errorCategory: z.enum(['TEMPORARY', 'PERMANENT', 'RENDER', 'RECIPIENT', 'CONFIG', 'UNCERTAIN']).optional(),
  referenceId: z.string().trim().min(1).max(128).optional(),
});
export type ListNotificationLogsQuery = z.infer<typeof ListNotificationLogsQuerySchema>;

export const BulkResendLogsSchema = z.object({
  ids: z.array(z.string().uuid()).max(500).optional(),
  referenceId: z.string().trim().min(1).max(128).optional(),
  type: z.string().trim().min(1).max(64).optional(),
  errorCategory: z.enum(['TEMPORARY', 'PERMANENT', 'RENDER', 'RECIPIENT', 'CONFIG', 'UNCERTAIN']).optional(),
  includeStuckPending: z.boolean().optional(),
});

export const ClearSuppressionSchema = z.object({
  email: z.string().trim().max(255).email(),
});

const RoleEnum = z.enum(ROLE_VALUES);

export const BroadcastTargetConfigSchema = z.object({
  mode: z.enum(['roles', 'users', 'user_segment', 'vendor_segment']).optional(),
  allUsers: z.boolean().optional(),
  role: RoleEnum.optional(),
  roles: z.array(RoleEnum).max(20).optional(),
  userIds: z.array(z.string().uuid()).max(1000).optional(),
  emails: z.array(z.string().trim().max(255).email()).max(1000).optional(),
  userSegment: z
    .object({
      status: z.enum(['ACTIVE', 'BLOCKED', 'ALL']).optional(),
      emailVerified: z.boolean().optional(),
      emailMarketingConsent: z.boolean().optional(),
      signedUpWithinDays: z.number().int().min(1).max(365).optional(),
      activity: z
        .enum(['ordered_last_30d', 'inactive_30d', 'inactive_90d', 'repeat_buyers', 'abandoned_cart'])
        .optional(),
      state: z.string().trim().max(80).optional(),
      city: z.string().trim().max(80).optional(),
    })
    .optional(),
  vendorSegment: z
    .object({
      vendorStatus: z.enum(['APPROVED', 'PENDING', 'SUSPENDED']).optional(),
      kycVerified: z.boolean().optional(),
      categoryIds: z.array(z.string().uuid()).max(50).optional(),
      state: z.string().trim().max(80).optional(),
      minPerformanceScore: z.number().min(0).max(5).optional(),
      maxPerformanceScore: z.number().min(0).max(5).optional(),
    })
    .optional(),
  excludeUserIds: z.array(z.string().uuid()).max(500).optional(),
  excludeRoles: z.array(RoleEnum).max(20).optional(),
});

export const BroadcastNotificationSchema = BroadcastTargetConfigSchema.extend({
  subject: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(5000),
  ctaLabel: z.string().trim().max(80).optional(),
  ctaUrl: z.string().trim().url().max(500).optional().or(z.literal('')),
  classification: z.enum(['operational', 'marketing']).optional(),
  priority: z.enum(['standard', 'high']).optional(),
  channels: z.array(z.enum(['EMAIL', 'PUSH', 'IN_APP'])).min(1).max(3).optional(),
  scheduledAt: z.string().trim().datetime().nullable().optional(),
}).refine(hasBroadcastTarget, {
  message: 'Select a role, specific users, or segment to target.',
  path: ['role'],
});
export type BroadcastNotificationRequest = z.infer<typeof BroadcastNotificationSchema>;

export const BroadcastPreviewSchema = z.object({
  targetConfig: BroadcastTargetConfigSchema,
  classification: z.enum(['operational', 'marketing']).optional(),
  channels: z.array(z.enum(['EMAIL', 'PUSH', 'IN_APP'])).optional(),
  page: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const BroadcastRenderPreviewSchema = z.object({
  subject: z.string().trim().max(200),
  message: z.string().trim().max(5000),
  ctaLabel: z.string().trim().max(80).optional(),
  ctaUrl: z.string().trim().max(500).optional(),
  classification: z.enum(['operational', 'marketing']).optional(),
  theme: z.enum(['light', 'dark']).optional(),
});
