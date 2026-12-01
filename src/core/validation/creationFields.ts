import { z } from 'zod';
import { PINCODE_PATTERN } from '@core/constants/pincode';
export const optionalGstin = z
  .string()
  .trim()
  .max(15)
  .refine(
    (value) => !value || /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(value.toUpperCase()),
    'Enter a valid 15-character GSTIN',
  )
  .transform((value) => value.toUpperCase())
  .optional();
export const optionalPincode = z
  .string()
  .trim()
  .refine((value) => !value || PINCODE_PATTERN.test(value), 'Enter a valid 6-digit delivery pincode')
  .optional();
export const newPassword = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'Password must be at most 72 UTF-8 bytes');
