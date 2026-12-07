import { z } from 'zod';

export const PushSubscriptionSchema = z.object({
  endpoint: z.string().trim().max(2048).url(),
  keys: z.object({
    p256dh: z.string().trim().min(1).max(512),
    auth: z.string().trim().min(1).max(512),
  }),
});

export const RemovePushSubscriptionSchema = z.object({
  endpoint: z.string().trim().max(2048).url(),
});
