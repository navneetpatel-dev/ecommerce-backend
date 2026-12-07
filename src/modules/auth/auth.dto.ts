import { newPassword } from '@core/validation/creationFields';
import { z } from 'zod';
import { optionalPhoneSchema } from '@core/validation/phone';

/**
 * Emails are stored and looked up lowercase everywhere (see `User` model's
 * `beforeValidate` hook) — normalize at the validation boundary too, so a
 * differently-cased login/OTP/reset request still matches the stored account.
 */
const emailSchema = z.string().trim().max(255).email().toLowerCase();

export const RegisterSchema = z.object({
  email: emailSchema,
  password: newPassword,
  name: z.string().trim().min(1).max(120),
  phone: optionalPhoneSchema.optional(),
});

export const LoginSchema = z.object({
  email: emailSchema,
  password: z.string(),
});

export const RequestOtpSchema = z.object({
  email: emailSchema,
});

export const VerifyOtpSchema = RequestOtpSchema.extend({
  code: z.string().regex(/^\d{6}$/),
});

export const RefreshSchema = z.object({
  refreshToken: z.string(),
});

export const ForgotPasswordSchema = z.object({
  email: emailSchema,
});

export const ResetPasswordSchema = z.object({
  token: z.string(),
  newPassword,
});

export const ChangePasswordSchema = z
  .object({
    currentPassword: z.string(),
    newPassword,
  })
  // B-52: "changing" to the same password used to succeed silently.
  .refine((body) => body.newPassword !== body.currentPassword, {
    message: 'Choose a different password from your current one',
    path: ['newPassword'],
  });

export const VerifyEmailSchema = z.object({
  token: z.string().min(1),
});

export const ResendVerificationByEmailSchema = z.object({
  email: emailSchema,
});

export type RegisterRequest = z.infer<typeof RegisterSchema>;
export type LoginRequest = z.infer<typeof LoginSchema>;
export type RequestOtpRequest = z.infer<typeof RequestOtpSchema>;
export type VerifyOtpRequest = z.infer<typeof VerifyOtpSchema>;
export type RefreshRequest = z.infer<typeof RefreshSchema>;
export const ImpersonateParamsSchema = z.object({ userId: z.string().uuid() }).strict();
/** A support session needs a written reason: it is kept in the audit log next to who started it and who it was for. */
export const ImpersonateBodySchema = z.object({ reason: z.string().trim().min(10, 'Give a reason of at least 10 characters').max(500) }).strict();

export type ForgotPasswordRequest = z.infer<typeof ForgotPasswordSchema>;
export type ResetPasswordRequest = z.infer<typeof ResetPasswordSchema>;
export type ChangePasswordRequest = z.infer<typeof ChangePasswordSchema>;
export type VerifyEmailRequest = z.infer<typeof VerifyEmailSchema>;
export type ResendVerificationByEmailRequest = z.infer<typeof ResendVerificationByEmailSchema>;
