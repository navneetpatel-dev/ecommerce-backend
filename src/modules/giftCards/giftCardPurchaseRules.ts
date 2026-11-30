import { Op } from 'sequelize';
import { GiftCard } from '@database/models/giftCard.model';
import { AppError } from '@core/errors/AppError';
import { ValidationError } from '@core/errors/ValidationError';
import { ERROR_CODES } from '@core/constants/errors';
import { GIFT_CARD_STATUS } from '@core/constants/statuses';
import { settingsService } from '@modules/settings/settings.service';
import { roundMoney } from '@modules/pricing/money';

const PENDING_WINDOW_MS = 30 * 60 * 1000;
const MAX_PENDING_PER_USER = 5;

export interface ResolvedGiftCardPurchasePolicy {
  amount: number;
  validityDays: number;
}

/**
 * Enforces dynamic platform settings (enabled flag, min/max amount) and
 * per-user purchase velocity limits before creating a gift card order.
 */
export async function assertGiftCardPurchaseAllowed(
  userId: string,
  rawAmount: number,
): Promise<ResolvedGiftCardPurchasePolicy> {
  const settings = await settingsService.getPlatformSettings();

  if (!settings.giftCardsEnabled) {
    throw new AppError('Gift card purchases are currently disabled', 503, ERROR_CODES.GIFT_CARD_INVALID);
  }

  const amount = roundMoney(rawAmount);
  const minInr = settings.giftCardMinAmountInr;
  const maxInr = settings.giftCardMaxAmountInr;

  if (amount < minInr) {
    throw new ValidationError({
      fieldErrors: { amount: [`Minimum gift card amount is ₹${minInr}`] },
      formErrors: [],
    });
  }
  if (amount > maxInr) {
    throw new ValidationError({
      fieldErrors: { amount: [`Maximum gift card amount is ₹${maxInr}`] },
      formErrors: [],
    });
  }

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const dailyCount = await GiftCard.count({
    where: {
      purchaserId: userId,
      createdAt: { [Op.gte]: startOfDay },
      status: { [Op.ne]: GIFT_CARD_STATUS.FAILED },
    },
  });
  if (dailyCount >= settings.giftCardMaxDailyPurchasesPerUser) {
    throw new AppError(
      `Daily limit of ${settings.giftCardMaxDailyPurchasesPerUser} gift card purchases reached`,
      429,
      ERROR_CODES.RATE_LIMITED,
    );
  }

  const pendingCount = await GiftCard.count({
    where: {
      purchaserId: userId,
      status: GIFT_CARD_STATUS.PENDING,
      createdAt: { [Op.gte]: new Date(Date.now() - PENDING_WINDOW_MS) },
    },
  });
  if (pendingCount >= MAX_PENDING_PER_USER) {
    throw new AppError(
      'Too many pending gift card payments. Complete or wait for existing ones to expire.',
      429,
      ERROR_CODES.RATE_LIMITED,
    );
  }

  return { amount, validityDays: settings.giftCardValidityDays };
}
