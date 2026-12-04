import { creationKey, creationReceipt } from '@core/http/creationOperation';
import { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { checkoutService } from './checkout.service';
import {
  CancelCheckoutSchema,
  CreateCheckoutSchema,
  CheckoutQuoteSchema,
  ResumeCheckoutSchema,
} from './checkout.dto';
import { checkoutPaymentSession } from './checkoutPaymentSession';
import { verifyPayment } from '@modules/payments/payments.controller';

export const getCheckoutQuote = asyncHandler(async (req: Request, res: Response) => {
  const dto = CheckoutQuoteSchema.parse(req.body);
  const quote = await checkoutService.getQuote(req.user!.id, dto);
  res.json(ok(quote));
});

export const createCheckout = asyncHandler(async (req: Request, res: Response) => {
  const dto = CreateCheckoutSchema.parse(req.body);
  const result = await checkoutService.createOrderFromCart(req.user!.id, dto, creationKey(req.headers['idempotency-key']));
  res.status(201).json(ok(result));
});

/** Resume an acknowledged or interrupted placement with its original operation key. */
export const recoverCheckout = asyncHandler(async (req: Request, res: Response) => {
  const receipt = await creationReceipt(req.user!.id, 'CHECKOUT', creationKey(req.params.key));
  const result = receipt ? await checkoutPaymentSession(receipt.resourceId) : null;
  res.json(ok(result));
});

export const cancelCheckout = asyncHandler(async (req: Request, res: Response) => {
  const dto = CancelCheckoutSchema.parse(req.body);
  const result = await checkoutService.cancelPendingCheckout(req.user!.id, dto);
  res.json(ok(result));
});

/** Reopens Checkout for an existing unpaid Razorpay order. Does not create another gateway order. */
export const resumeCheckout = asyncHandler(async (req: Request, res: Response) => {
  const dto = ResumeCheckoutSchema.parse(req.body);
  const result = await checkoutService.resumePendingPayment(req.user!.id, dto.orderId);
  res.json(ok(result));
});

/** UX confirmation only — webhook remains the source of truth for PAID. */
export { verifyPayment as verifyCheckoutPayment };
