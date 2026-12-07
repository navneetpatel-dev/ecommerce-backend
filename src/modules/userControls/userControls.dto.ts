import { z } from 'zod';
import { textField, uuidField } from '@core/http/textValidation';

/** Every admin action on a person or a store carries a written reason: it is kept in the log, and often shown to them. */
export const adminReason = textField('Reason', { min: 10, max: 500 });

export const IdParamsSchema = z.object({ id: uuidField('ID') }).strict();
export const SessionParamsSchema = z
  .object({ id: uuidField('user ID'), family: textField('Session family', { max: 128 }) })
  .strict();

export const ForceLogoutSchema = z.object({ reason: adminReason }).strict();

/** REQUIRE_CHANGE forces a new password at the next sign-in; SEND_LINK also emails a reset link. */
export const ForcePasswordResetSchema = z.object({ mode: z.enum(['REQUIRE_CHANGE', 'SEND_LINK']), reason: adminReason }).strict();

export const RestrictSchema = z.object({ reason: adminReason }).strict();
export const UnrestrictSchema = z.object({ reason: adminReason.optional() }).strict();

export type ForcePasswordResetRequest = z.infer<typeof ForcePasswordResetSchema>;
export { AdminMessageSchema } from './adminMessage';
