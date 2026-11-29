import { VENDOR_STATUS } from '@core/constants/statuses';
import { ERROR_CODES } from '@core/constants/errors';
import { AppError } from '@core/errors/AppError';
import { Vendor } from '@database/models/vendor.model';
import { settingsService } from '@modules/settings/settings.service';

/**
 * A suspended seller's logins cannot sign in or use the API. Returns what to tell them (the
 * reason they were given and where to write), or null when the account may be used.
 */
export async function suspendedSellerMessage(vendorId: string | null | undefined): Promise<string | null> {
  if (!vendorId) return null;
  const vendor = await Vendor.findByPk(vendorId, { attributes: ['status', 'suspensionReason'] });
  if (vendor?.status !== VENDOR_STATUS.SUSPENDED) return null;
  const { supportEmail } = await settingsService.getPlatformSettings();
  const reason = vendor.suspensionReason?.trim().replace(/[.\s]+$/, '');
  return [
    'Your seller account is suspended, so you cannot sign in or use it.',
    reason ? `Reason: ${reason}.` : '',
    `If you think this is a mistake, write to ${supportEmail}.`,
  ].filter(Boolean).join(' ');
}

/** Refuses to start or renew a session for a suspended seller. */
export async function assertSellerMaySignIn(vendorId: string | null | undefined, httpStatus: 401 | 403 = 403): Promise<void> {
  const message = await suspendedSellerMessage(vendorId);
  if (message) throw new AppError(message, httpStatus, ERROR_CODES.SELLER_ACCOUNT_SUSPENDED);
}
