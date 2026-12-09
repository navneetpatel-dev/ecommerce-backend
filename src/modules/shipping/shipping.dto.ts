import { z } from 'zod';
import { SHIPPING_METHOD_VALUES } from '@core/constants/statuses';
import { PINCODE_PATTERN } from '@core/constants/pincode';
import { ERROR_MESSAGES } from '@core/constants/errors';

export const GetPincodeValidationSchema = z.object({
  pincode: z.string().trim().regex(PINCODE_PATTERN, ERROR_MESSAGES.PINCODE_INVALID),
});

export const GetShippingRatesSchema = z
  .object({
    pincode: z.string().trim().regex(PINCODE_PATTERN, ERROR_MESSAGES.PINCODE_INVALID),
    state: z.string().optional(),
    weight: z.preprocess((value) => (value === undefined || value === '' ? undefined : value), z.coerce.number().positive().optional()),
    method: z.enum(SHIPPING_METHOD_VALUES).optional(),
    productId: z.string().uuid().optional(),
    variantId: z.string().uuid().optional(),
    vendorId: z.string().uuid().optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.productId && !value.vendorId && value.weight == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['weight'],
        message: ERROR_MESSAGES.SHIPPING_WEIGHT_REQUIRED,
      });
    }
  });

/** The basket's vendors, so the answer can name the one that does not ship there. */
function toVendorIdList(value: string | string[]): string[] {
  return (Array.isArray(value) ? value : value.split(',')).map((part) => part.trim()).filter(Boolean);
}

export const GetServiceabilitySchema = z.object({
  pincode: z.string().trim().regex(PINCODE_PATTERN, ERROR_MESSAGES.PINCODE_INVALID),
  state: z.string().trim().max(100).optional(),
  vendorIds: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((value) => (value === undefined ? undefined : toVendorIdList(value)))
    .pipe(z.array(z.string().uuid()).max(50).optional()),
});

export const CreateZoneSchema = z.object({
  name: z.string().trim().min(1, 'Zone name is required').max(120, 'Zone name must be at most 120 characters'),
  states: z.array(z.string().trim().min(1).max(100)).optional(),
  pincodePrefixes: z.array(z.string().trim().min(1).max(12)).optional(),
});

export const UpdateZoneSchema = z.object({
  name: z.string().trim().min(1, 'Zone name is required').max(120, 'Zone name must be at most 120 characters').optional(),
  states: z.array(z.string().trim().min(1).max(100)).optional(),
  pincodePrefixes: z.array(z.string().trim().min(1).max(12)).optional(),
});

export const CreateRateSchema = z.object({
  zoneId: z.string().uuid(),
  method: z.enum(SHIPPING_METHOD_VALUES),
  minWeightGrams: z.number().int().min(0).optional(),
  maxWeightGrams: z.number().int().positive(),
  price: z.number().min(0),
  estimatedDays: z.number().int().positive(),
  freeShippingThreshold: z.number().min(0).optional(),
  vendorId: z.string().uuid().optional(),
});

export const UpdateRateSchema = CreateRateSchema.partial().extend({
  freeShippingThreshold: z.number().min(0).nullish(),
  vendorId: z.string().uuid().nullish(),
});

export { RescheduleDeliverySchema } from './redeliverySlot';

export const ConfirmRedeliverySchema = z.object({ slot: z.string().trim().min(1).max(64) });

/** Statuses an admin can move a shipment to by hand (`adminShipmentStatusService.updateStatus`). */
export const ADMIN_SHIPMENT_STATUSES = [
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'FAILED',
  'RTO_INITIATED',
  'RTO_DELIVERED',
] as const;
export type AdminShipmentStatus = (typeof ADMIN_SHIPMENT_STATUSES)[number];

export const AdminShipmentStatusSchema = z
  .object({
    status: z.enum(ADMIN_SHIPMENT_STATUSES),
    reason: z.string().trim().max(500).optional(),
    codCollected: z.boolean().optional(),
    codCollectedAmount: z.number().positive().optional(),
  })
  .strict();

export const WebhookPayloadSchema = z.object({
  trackingNumber: z.string().trim().min(1).max(120),
  status: z.string().trim().min(1).max(64),
  codCollectedAmount: z.number().nonnegative().optional(),
});

export type GetShippingRatesRequest = z.infer<typeof GetShippingRatesSchema>;
export type CreateZoneRequest = z.infer<typeof CreateZoneSchema>;
export type UpdateZoneRequest = z.infer<typeof UpdateZoneSchema>;
export type CreateRateRequest = z.infer<typeof CreateRateSchema>;
export type UpdateRateRequest = z.infer<typeof UpdateRateSchema>;
export type WebhookPayload = z.infer<typeof WebhookPayloadSchema>;
export type { RescheduleDeliveryRequest } from './redeliverySlot';
export type AdminShipmentStatusRequest = z.infer<typeof AdminShipmentStatusSchema>;
