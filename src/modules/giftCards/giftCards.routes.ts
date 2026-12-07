import { Router } from 'express';
import { authenticate } from '@middleware/auth.middleware';
import { blockNewPurchasesDuringMaintenance } from '@middleware/maintenance.middleware';
import { validate } from '@middleware/validate.middleware';
import { authRateLimiter } from '@middleware/rateLimiter.middleware';
import { authorize, requireCustomer } from '@middleware/rbac.middleware';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import {
  PurchaseGiftCardSchema,
  VerifyGiftCardPurchaseSchema,
  RedeemGiftCardSchema,
  AdminGiftCardListQuerySchema,
  CancelGiftCardSchema,
  AdminResendGiftCardSchema,
  ExtendGiftCardExpirySchema,
  AdminIssueGiftCardSchema,
} from './giftCards.dto';
import { blockWhenRestricted } from '@modules/userControls/restrictMode';
import * as giftCardsController from './giftCards.controller';

const router = Router();

router.post(
  '/purchase',
  authenticate,
  requireCustomer,
  blockWhenRestricted('customer'),
  blockNewPurchasesDuringMaintenance,
  validate(PurchaseGiftCardSchema),
  giftCardsController.purchaseGiftCard,
);

router.post(
  '/verify',
  authenticate,
  requireCustomer,
  validate(VerifyGiftCardPurchaseSchema),
  giftCardsController.verifyGiftCardPurchase,
);

router.post(
  '/redeem',
  authenticate,
  requireCustomer,
  validate(RedeemGiftCardSchema),
  giftCardsController.redeemGiftCard,
);

// Named routes before '/:code', which would otherwise take them as a code.
router.get('/mine', authenticate, requireCustomer, giftCardsController.myGiftCards);
router.post('/:id/resend', authenticate, requireCustomer, authRateLimiter, giftCardsController.resendGiftCard);
router.get(
  '/admin',
  authenticate,
  authorize(PERMISSIONS.GIFT_CARD_MANAGE),
  validate(AdminGiftCardListQuerySchema, 'query'),
  giftCardsController.adminListGiftCards,
);
router.get('/admin/liability', authenticate, authorize(PERMISSIONS.GIFT_CARD_MANAGE), giftCardsController.adminGiftCardLiability);
router.post(
  '/admin/issue',
  authenticate,
  authorize(PERMISSIONS.GIFT_CARD_MANAGE),
  validate(AdminIssueGiftCardSchema),
  giftCardsController.adminIssueGiftCard,
);
router.post(
  '/admin/:id/cancel',
  authenticate,
  authorize(PERMISSIONS.GIFT_CARD_MANAGE),
  validate(CancelGiftCardSchema),
  giftCardsController.adminCancelGiftCard,
);
router.post(
  '/admin/:id/retry-refund',
  authenticate,
  authorize(PERMISSIONS.GIFT_CARD_MANAGE),
  giftCardsController.adminRetryGiftCardRefund,
);
router.post(
  '/admin/:id/resend',
  authenticate,
  authorize(PERMISSIONS.GIFT_CARD_MANAGE),
  authRateLimiter,
  validate(AdminResendGiftCardSchema),
  giftCardsController.adminResendGiftCard,
);
router.post(
  '/admin/:id/extend-expiry',
  authenticate,
  authorize(PERMISSIONS.GIFT_CARD_MANAGE),
  validate(ExtendGiftCardExpirySchema),
  giftCardsController.adminExtendGiftCardExpiry,
);
router.get(
  '/admin/:id/timeline',
  authenticate,
  authorize(PERMISSIONS.GIFT_CARD_MANAGE),
  giftCardsController.adminGiftCardTimeline,
);

router.get('/:code', authRateLimiter, giftCardsController.getGiftCardByCode);

export default router;
