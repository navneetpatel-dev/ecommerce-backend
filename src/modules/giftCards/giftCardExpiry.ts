import { ValidationError } from '@core/errors/ValidationError';
import { istDateString } from '@modules/pricing/istCalendar';

const MAX_EXTENSION_YEARS = 10;

export function assertFutureGiftCardExpiry(expiresAt: Date, now = new Date()): void {
  if (!Number.isFinite(expiresAt.getTime())) {
    throw new ValidationError({ expiresAt: ['Select a valid expiry date'] });
  }
  if (expiresAt <= now) {
    throw new ValidationError({ expiresAt: ['Expiry date must be in the future'] });
  }
}

export function assertGiftCardExpiryExtension(
  expiresAt: Date,
  currentExpiry: Date,
  now = new Date(),
): void {
  assertFutureGiftCardExpiry(expiresAt, now);
  const expiryDay = istDateString(expiresAt);
  if (expiryDay <= istDateString(currentExpiry)) {
    throw new ValidationError({ expiresAt: ['New expiry date must be after the current expiry date'] });
  }
  const maxDay = new Date(`${istDateString(now)}T00:00:00Z`);
  maxDay.setUTCFullYear(maxDay.getUTCFullYear() + MAX_EXTENSION_YEARS);
  if (expiryDay > maxDay.toISOString().slice(0, 10)) {
    throw new ValidationError({ expiresAt: [`Expiry date cannot be more than ${MAX_EXTENSION_YEARS} years from now`] });
  }
}
