import { z } from 'zod';
import { PINCODE_PATTERN } from '@core/constants/pincode';
import { ERROR_CODES, ERROR_MESSAGES } from '@core/constants/errors';
import { AppError } from '@core/errors/AppError';
import indiaDeliveryPincodes from './indiaDeliveryPincodes.json';

const PINCODE_NOT_FOUND_MESSAGE = 'Invalid pincode';
const knownDeliveryPincodes = new Set(indiaDeliveryPincodes.pincodes);

export function isKnownDeliveryPincode(pincode: string): boolean {
  return knownDeliveryPincodes.has(pincode.trim());
}

export const deliveryAddressPincodeSchema = z
  .string()
  .trim()
  .regex(PINCODE_PATTERN, ERROR_MESSAGES.PINCODE_INVALID)
  .refine(isKnownDeliveryPincode, PINCODE_NOT_FOUND_MESSAGE);

export function assertKnownDeliveryPincode(pincode: string): void {
  if (!isKnownDeliveryPincode(pincode)) {
    throw new AppError(PINCODE_NOT_FOUND_MESSAGE, 422, ERROR_CODES.PINCODE_INVALID, {
      fieldErrors: { pincode: [PINCODE_NOT_FOUND_MESSAGE] },
    });
  }
}
