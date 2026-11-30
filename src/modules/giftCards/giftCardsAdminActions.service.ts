import { sequelize } from '@database/models';
import { AuditLog } from '@database/models/auditLog.model';
import { GiftCard } from '@database/models/giftCard.model';
import { User } from '@database/models/user.model';
import { AppError } from '@core/errors/AppError';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { ERROR_CODES, ERROR_MESSAGES } from '@core/constants/errors';
import { GIFT_CARD_STATUS } from '@core/constants/statuses';
import { logger } from '@core/logger';
import { logAudit } from '@modules/audit/audit.service';
import { paymentsService } from '@modules/payments/payments.service';
import { roundMoney, toPaise } from '@modules/pricing/money';
import { settingsService } from '@modules/settings/settings.service';
import { generateGiftCardCode } from './giftCardCode';
import type { AdminIssueGiftCardRequest } from './giftCards.dto';
import { sendGiftCardPurchasedEmail } from './giftCardEmail';
import { effectiveGiftCardStatus, toGiftCardView } from './giftCardViews';

import { assertGiftCardExpiryExtension } from './giftCardExpiry';

const MAX_EXTENSION_YEARS = 10;

export type GiftCardTimelineEvent = {
  id: string;
  action: string;
  timestamp: string;
  actor: { id: string; name: string | null; email: string } | null;
  metadata: Record<string, unknown>;
};

async function triggerCardRefund(card: GiftCard): Promise<GiftCard> {
  if (!card.razorpayPaymentId) return card;
  try {
    const refundId = await paymentsService.createRazorpayRefund(
      card.razorpayPaymentId,
      toPaise(card.amount),
      { purpose: 'gift_card_cancel', giftCardId: card.id, reason: 'GIFT_CARD_CANCEL' },
    );
    await card.update({ refundStatus: 'SUCCEEDED', razorpayRefundId: refundId });
  } catch (err) {
    logger.warn('Gift card cancellation refund failed', { giftCardId: card.id, err });
    await card.update({ refundStatus: 'FAILED' });
  }
  return card;
}

export const giftCardsAdminActionsService = {
  async cancel(actorId: string, giftCardId: string, reason: string, refund = false) {
    const card = await sequelize.transaction(async (transaction) => {
      const row = await GiftCard.findByPk(giftCardId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!row) throw new NotFoundError('Gift card');
      if (effectiveGiftCardStatus(row) !== GIFT_CARD_STATUS.ACTIVE) {
        throw new AppError(ERROR_MESSAGES.GIFT_CARD_NOT_CANCELLABLE, 409, ERROR_CODES.GIFT_CARD_NOT_CANCELLABLE);
      }
      if (refund && (!row.paidAt || !row.razorpayPaymentId)) {
        throw new ValidationError({ fieldErrors: { refund: ['Only paid gift cards can be refunded'] }, formErrors: [] });
      }
      await row.update(
        {
          status: GIFT_CARD_STATUS.CANCELLED,
          cancelledAt: new Date(),
          cancelReason: reason,
          refundStatus: refund ? 'INITIATED' : 'NONE',
          updatedBy: actorId,
        },
        { transaction },
      );
      await logAudit({
        actorId,
        action: 'GIFT_CARD_CANCELLED',
        entityType: 'GiftCard',
        entityId: row.id,
        metadata: { code: row.code, amount: Number(row.amount), reason, refund },
        transaction,
      });
      return row;
    });

    if (refund) {
      await triggerCardRefund(card);
    }
    return toGiftCardView(card);
  },

  async retryRefund(actorId: string, giftCardId: string) {
    const card = await sequelize.transaction(async (transaction) => {
      const row = await GiftCard.findByPk(giftCardId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!row) throw new NotFoundError('Gift card');
      if (row.status !== GIFT_CARD_STATUS.CANCELLED || row.refundStatus !== 'FAILED') {
        throw new AppError('Only a failed cancellation refund can be retried', 409, ERROR_CODES.GIFT_CARD_NOT_CANCELLABLE);
      }
      if (!row.razorpayPaymentId) {
        throw new ValidationError({ fieldErrors: { refund: ['No Razorpay payment recorded for this card'] }, formErrors: [] });
      }
      await row.update({ refundStatus: 'INITIATED', updatedBy: actorId }, { transaction });
      await logAudit({
        actorId,
        action: 'GIFT_CARD_REFUND_RETRIED',
        entityType: 'GiftCard',
        entityId: row.id,
        metadata: { code: row.code, amount: Number(row.amount) },
        transaction,
      });
      return row;
    });

    await triggerCardRefund(card);
    return toGiftCardView(card);
  },

  async resend(actorId: string, giftCardId: string, input: { reason?: string }) {
    const card = await sequelize.transaction(async (transaction) => {
      const row = await GiftCard.findByPk(giftCardId, {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!row) throw new NotFoundError('Gift card');
      if (effectiveGiftCardStatus(row) !== GIFT_CARD_STATUS.ACTIVE) {
        throw new AppError('Only active gift cards can be resent', 409, ERROR_CODES.GIFT_CARD_NOT_RESENDABLE);
      }
      await logAudit({
        actorId,
        action: 'GIFT_CARD_RESENT_BY_ADMIN',
        entityType: 'GiftCard',
        entityId: row.id,
        metadata: {
          code: row.code,
          recipientEmail: row.recipientEmail,
          ...(input.reason ? { reason: input.reason } : {}),
        },
        transaction,
      });
      return row;
    });

    await sendGiftCardPurchasedEmail(card, { resend: true });
    return toGiftCardView(card);
  },

  async extendExpiry(actorId: string, giftCardId: string, expiresAt: Date, reason: string) {
    const card = await sequelize.transaction(async (transaction) => {
      const row = await GiftCard.findByPk(giftCardId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!row) throw new NotFoundError('Gift card');
      const currentStatus = effectiveGiftCardStatus(row);
      const canExtend =
        (currentStatus === GIFT_CARD_STATUS.ACTIVE || currentStatus === GIFT_CARD_STATUS.EXPIRED) &&
        row.redeemedAt === null &&
        (row.paidAt !== null || row.issuanceSource === 'ADMIN_ISSUED');
      if (!canExtend) {
        throw new AppError('Only paid active or expired gift cards can have their expiry extended', 409, ERROR_CODES.GIFT_CARD_INVALID);
      }

      const previousExpiresAt = row.expiresAt;
      if (!previousExpiresAt) {
        throw new ValidationError({ expiresAt: ['This gift card has no expiry date to extend'] });
      }
      assertGiftCardExpiryExtension(expiresAt, previousExpiresAt);
      const previousStatus = currentStatus;
      await row.update(
        {
          expiresAt,
          status: GIFT_CARD_STATUS.ACTIVE,
          updatedBy: actorId,
        },
        { transaction },
      );
      await logAudit({
        actorId,
        action: 'GIFT_CARD_EXPIRY_EXTENDED',
        entityType: 'GiftCard',
        entityId: row.id,
        metadata: {
          code: row.code,
          previousExpiresAt: previousExpiresAt.toISOString(),
          newExpiresAt: expiresAt.toISOString(),
          previousStatus,
          reason,
        },
        transaction,
      });
      return row;
    });
    return toGiftCardView(card);
  },

  async timeline(giftCardId: string): Promise<GiftCardTimelineEvent[]> {
    const card = await GiftCard.findByPk(giftCardId);
    if (!card) throw new NotFoundError('Gift card');

    const logs = await AuditLog.findAll({
      where: { entityType: 'GiftCard', entityId: giftCardId },
      include: [{ model: User, as: 'actor', attributes: ['id', 'name', 'email'], required: false }],
      order: [['createdAt', 'DESC']],
    });

    return logs.map((log) => {
      const actorRow = (log as AuditLog & { actor?: { id: string; name: string | null; email: string } | null }).actor;
      return {
        id: log.id,
        action: log.action,
        timestamp: log.createdAt.toISOString(),
        actor: actorRow ? { id: actorRow.id, name: actorRow.name ?? null, email: actorRow.email } : null,
        metadata: (log.metadata ?? {}) as Record<string, unknown>,
      };
    });
  },

  /** Issues an ACTIVE complimentary gift card immediately without Razorpay payment. */
  async issue(actorId: string, data: AdminIssueGiftCardRequest) {
    const settings = await settingsService.getPlatformSettings();
    const amount = roundMoney(data.amount);
    if (amount < settings.giftCardMinAmountInr) {
      throw new ValidationError({ fieldErrors: { amount: [`Minimum gift card amount is ₹${settings.giftCardMinAmountInr}`] }, formErrors: [] });
    }
    if (amount > settings.giftCardMaxAmountInr) {
      throw new ValidationError({ fieldErrors: { amount: [`Maximum gift card amount is ₹${settings.giftCardMaxAmountInr}`] }, formErrors: [] });
    }

    const now = new Date();
    const maxDate = new Date(now);
    maxDate.setFullYear(maxDate.getFullYear() + MAX_EXTENSION_YEARS);
    const expiresAt = data.expiresAt;
    if (expiresAt.getTime() <= now.getTime()) {
      throw new ValidationError({ fieldErrors: { expiresAt: ['Expiry date must be in the future'] }, formErrors: [] });
    }
    if (expiresAt.getTime() > maxDate.getTime()) {
      throw new ValidationError({ fieldErrors: { expiresAt: [`Expiry date cannot be more than ${MAX_EXTENSION_YEARS} years from now`] }, formErrors: [] });
    }

    let code = '';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = generateGiftCardCode();
      if (!(await GiftCard.findOne({ where: { code: candidate } }))) {
        code = candidate;
        break;
      }
    }
    if (!code) throw new AppError('Could not generate a unique gift card code', 500, ERROR_CODES.INTERNAL_ERROR);

    const card = await sequelize.transaction(async (transaction) => {
      const created = await GiftCard.create(
        {
          code,
          amount,
          purchaserId: actorId,
          recipientEmail: data.recipientEmail,
          recipientName: data.recipientName ?? null,
          message: data.message ?? null,
          redeemedByUserId: null,
          redeemedAt: null,
          paidAt: null,
          expiresAt,
          status: GIFT_CARD_STATUS.ACTIVE,
          issuanceSource: 'ADMIN_ISSUED',
          issueReason: data.reason,
          razorpayOrderId: null,
          razorpayPaymentId: null,
          createdBy: actorId,
          updatedBy: actorId,
          deletedBy: null,
        },
        { transaction },
      );
      await logAudit({
        actorId,
        action: 'GIFT_CARD_ISSUED_BY_ADMIN',
        entityType: 'GiftCard',
        entityId: created.id,
        metadata: { code: created.code, amount, recipientEmail: data.recipientEmail, reason: data.reason, expiresAt: expiresAt.toISOString() },
        transaction,
      });
      return created;
    });

    await sendGiftCardPurchasedEmail(card);
    return toGiftCardView(card);
  },
};
