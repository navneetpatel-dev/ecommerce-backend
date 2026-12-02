import { ValidationError } from '@core/errors/ValidationError';

export function validShippingWeightBand(min: unknown, max: unknown): boolean {
  return Number(min ?? 0) >= 0 && Number(max) > 0 && Number(min ?? 0) <= Number(max);
}

export function assertShippingWeightBand(min: number, max: number): void {
  if (!validShippingWeightBand(min, max)) {
    throw new ValidationError({ maxWeightGrams: ['Maximum weight must be at least the minimum weight and greater than zero'] });
  }
}
