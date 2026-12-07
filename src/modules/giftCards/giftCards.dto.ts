import { z } from 'zod';

export const PurchaseGiftCardSchema = z.object({
  amount: z.preprocess(
    (val) => (val === '' || val === null ? undefined : val),
    z.coerce
      .number({
        error: (issue) =>
          issue.input === undefined ? 'Amount is required' : 'Amount must be a number',
      })
      .finite('Amount must be a valid number')
      .positive('Amount must be greater than zero')
      .max(500000, 'Maximum gift card amount is ₹500000'),
  ),
  recipientEmail: z
    .string()
    .trim()
    .max(255, 'Recipient email must be at most 255 characters')
    .email('Enter a valid recipient email'),
  recipientName: z
    .string()
    .trim()
    .max(120, 'Recipient name must be 120 characters or fewer')
    .optional(),
  message: z
    .string()
    .trim()
    .max(500, 'Message must be 500 characters or fewer')
    .optional(),
});
export type PurchaseGiftCardRequest = z.infer<typeof PurchaseGiftCardSchema>;

const GiftCardExpirySchema = z.union([
  z.date(),
  z.iso.date().transform((date) => new Date(`${date}T23:59:59.999+05:30`)),
  z.iso.datetime({ offset: true }).transform((value) => new Date(value)),
], { error: 'Select a valid expiry date' });

export const VerifyGiftCardPurchaseSchema = z
  .object({
    razorpay_order_id: z.string().trim().min(1).max(255).optional(),
    razorpay_payment_id: z.string().trim().min(1).max(255).optional(),
    razorpay_signature: z.string().trim().min(1).max(255).optional(),
    razorpayOrderId: z.string().trim().min(1).max(255).optional(),
    razorpayPaymentId: z.string().trim().min(1).max(255).optional(),
    razorpaySignature: z.string().trim().min(1).max(255).optional(),
    giftCardId: z.string().uuid().optional(),
  })
  .transform((body) => ({
    razorpayOrderId: body.razorpay_order_id ?? body.razorpayOrderId,
    razorpayPaymentId: body.razorpay_payment_id ?? body.razorpayPaymentId,
    razorpaySignature: body.razorpay_signature ?? body.razorpaySignature,
    giftCardId: body.giftCardId,
  }))
  .refine(
    (body) => Boolean(body.razorpayOrderId && body.razorpayPaymentId && body.razorpaySignature),
    { message: 'Razorpay payment details are required' },
  );
export type VerifyGiftCardPurchaseRequest = z.infer<typeof VerifyGiftCardPurchaseSchema>;

export const RedeemGiftCardSchema = z.object({
  code: z.string().trim().min(4).max(24),
});
export type RedeemGiftCardRequest = z.infer<typeof RedeemGiftCardSchema>;

export const AdminGiftCardListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['PENDING', 'ACTIVE', 'REDEEMED', 'EXPIRED', 'CANCELLED', 'FAILED']).optional(),
  /** Code, recipient email or buyer email. */
  search: z.string().trim().max(120).optional(),
  purchasedFrom: z.coerce.date().optional(),
  purchasedTo: z.coerce.date().optional(),
  minAmount: z.coerce.number().min(0).optional(),
  maxAmount: z.coerce.number().min(0).optional(),
  expiringWithinDays: z.coerce.number().int().min(1).max(365).optional(),
});
export type AdminGiftCardListQuery = z.infer<typeof AdminGiftCardListQuerySchema>;

export const CancelGiftCardSchema = z.object({
  reason: z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500),
  refund: z.boolean().optional().default(false),
});
export type CancelGiftCardRequest = z.infer<typeof CancelGiftCardSchema>;

export const AdminResendGiftCardSchema = z.object({
  reason: z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500).optional(),
});
export type AdminResendGiftCardRequest = z.infer<typeof AdminResendGiftCardSchema>;

export const AdminIssueGiftCardSchema = z.object({
  amount: z.preprocess(
    (val) => (val === '' || val === null ? undefined : val),
    z.coerce
      .number({
        error: (issue) =>
          issue.input === undefined ? 'Amount is required' : 'Amount must be a number',
      })
      .finite('Amount must be a valid number')
      .positive('Amount must be greater than zero')
      .max(500000, 'Maximum gift card amount is ₹500000'),
  ),
  recipientEmail: z
    .string()
    .trim()
    .max(255, 'Recipient email must be at most 255 characters')
    .email('Enter a valid recipient email'),
  recipientName: z.string().trim().max(120, 'Recipient name must be 120 characters or fewer').optional(),
  message: z.string().trim().max(500, 'Message must be 500 characters or fewer').optional(),
  reason: z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500),
  expiresAt: GiftCardExpirySchema,
});
export type AdminIssueGiftCardRequest = z.infer<typeof AdminIssueGiftCardSchema>;

export const ExtendGiftCardExpirySchema = z.object({
  expiresAt: GiftCardExpirySchema,
  reason: z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500),
});
export type ExtendGiftCardExpiryRequest = z.infer<typeof ExtendGiftCardExpirySchema>;
