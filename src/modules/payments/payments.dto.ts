import { z } from 'zod';

export const VerifyPaymentSchema = z
  .object({
    razorpay_order_id: z.string().trim().min(1).max(255).optional(),
    razorpay_payment_id: z.string().trim().min(1).max(255).optional(),
    razorpay_signature: z.string().trim().min(1).max(255).optional(),
    razorpayOrderId: z.string().trim().min(1).max(255).optional(),
    razorpayPaymentId: z.string().trim().min(1).max(255).optional(),
    razorpaySignature: z.string().trim().min(1).max(255).optional(),
  })
  .transform((body) => {
    const razorpayOrderId = body.razorpay_order_id ?? body.razorpayOrderId;
    const razorpayPaymentId = body.razorpay_payment_id ?? body.razorpayPaymentId;
    const razorpaySignature = body.razorpay_signature ?? body.razorpaySignature;
    return { razorpayOrderId, razorpayPaymentId, razorpaySignature };
  })
  .refine(
    (body) => Boolean(body.razorpayOrderId && body.razorpayPaymentId && body.razorpaySignature),
    { message: 'Missing verification fields' },
  );

export type VerifyPaymentRequest = z.infer<typeof VerifyPaymentSchema>;
