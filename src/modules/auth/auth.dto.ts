import { newPassword } from '@core/validation/creationFields';
import { z } from 'zod';
import { optionalPhoneSchema } from '@core/validation/phone';
import { emailField, textField, uuidField } from '@core/http/textValidation';

/**
 * Emails are stored and looked up lowercase everywhere (see `User` model's
 * `beforeValidate` hook) — normalize at the validation boundary too, so a
 * differently-cased login/OTP/reset request still matches the stored account.
 */
const emailSchema = emailField('Email address').toLowerCase();

export const RegisterSchema = z.object({
  email: emailSchema,
  password: newPassword,
  name: textField('Name', { max: 120 }),
  phone: optionalPhoneSchema.optional(),
});

export const LoginSchema = z.object({
  email: emailSchema,
  password: z
    .string()
    .min(1, 'Password is required')
    .max(128, 'Password must be at most 128 characters'),
});

export const RequestOtpSchema = z.object({
  email: emailSchema,
});

export const VerifyOtpSchema = RequestOtpSchema.extend({
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit verification code'),
});

export const RefreshSchema = z.object({
  refreshToken: z
    .string()
    .min(1, 'Refresh token is required')
    .max(2048, 'Refresh token is invalid'),
});

export const ForgotPasswordSchema = z.object({
  email: emailSchema,
});

export const ResetPasswordSchema = z.object({
  token: z
    .string()
    .trim()
    .min(1, 'Reset token is required')
    .max(512, 'Reset token is invalid'),
  newPassword,
});

export const ChangePasswordSchema = z
  .object({
    currentPassword: z
      .string()
      .min(1, 'Current password is required')
      .max(128, 'Password must be at most 128 characters'),
    newPassword,
  })
  // B-52: "changing" to the same password used to succeed silently.
  .refine((body) => body.newPassword !== body.currentPassword, {
    message: 'Choose a different password from your current one',
    path: ['newPassword'],
  });

export const VerifyEmailSchema = z.object({
  token: z
    .string()
    .trim()
    .min(1, 'Verification token is required')
    .max(512, 'Verification token is invalid'),
});

export const ResendVerificationByEmailSchema = z.object({
  email: emailSchema,
});

export type RegisterRequest = z.infer<typeof RegisterSchema>;
export type LoginRequest = z.infer<typeof LoginSchema>;
export type RequestOtpRequest = z.infer<typeof RequestOtpSchema>;
export type VerifyOtpRequest = z.infer<typeof VerifyOtpSchema>;
export type RefreshRequest = z.infer<typeof RefreshSchema>;
export const ImpersonateParamsSchema = z.object({ userId: uuidField('user ID') }).strict();
/** A support session needs a written reason: it is kept in the audit log next to who started it and who it was for. */
export const ImpersonateBodySchema = z.object({ reason: textField('Reason', { min: 10, max: 500 }) }).strict();

export type ForgotPasswordRequest = z.infer<typeof ForgotPasswordSchema>;
export type ResetPasswordRequest = z.infer<typeof ResetPasswordSchema>;
export type ChangePasswordRequest = z.infer<typeof ChangePasswordSchema>;
export type VerifyEmailRequest = z.infer<typeof VerifyEmailSchema>;
export type ResendVerificationByEmailRequest = z.infer<typeof ResendVerificationByEmailSchema>;
