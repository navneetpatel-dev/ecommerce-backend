import { blockWhenRestricted } from '@modules/userControls/restrictMode';
import { Router } from 'express';
import * as checkoutController from './checkout.controller';
import { authenticate } from '@middleware/auth.middleware';
import { requireCustomer } from '@middleware/rbac.middleware';
import { blockNewPurchasesDuringMaintenance } from '@middleware/maintenance.middleware';
import { validate } from '@middleware/validate.middleware';
import {
  CancelCheckoutSchema,
  CreateCheckoutSchema,
  CheckoutQuoteSchema,
  ResumeCheckoutSchema,
} from './checkout.dto';
import { VerifyPaymentSchema } from '@modules/payments/payments.dto';

const router = Router();

router.use(authenticate, requireCustomer);

router.post(
  '/quote',
  authenticate,
  validate(CheckoutQuoteSchema),
  checkoutController.getCheckoutQuote,
);

router.post(
  '/',
  authenticate,
  blockNewPurchasesDuringMaintenance,
  blockWhenRestricted('customer'),
  validate(CreateCheckoutSchema),
  checkoutController.createCheckout,
);

router.post('/operations/:key/recover', authenticate, checkoutController.recoverCheckout);

router.post(
  '/verify',
  authenticate,
  validate(VerifyPaymentSchema),
  checkoutController.verifyCheckoutPayment,
);

router.post(
  '/cancel',
  authenticate,
  validate(CancelCheckoutSchema),
  checkoutController.cancelCheckout,
);

router.post(
  '/resume',
  authenticate,
  blockNewPurchasesDuringMaintenance,
  blockWhenRestricted('customer'),
  validate(ResumeCheckoutSchema),
  checkoutController.resumeCheckout,
);

export default router;
