import { tagFilterQuery } from '@modules/adminTags/adminTags.dto';
import { inclusiveReportFrom, inclusiveReportTo } from '@modules/reports/engine/queryHelpers';
import { newPassword } from '@core/validation/creationFields';
import { z } from 'zod';
import { USER_STATUS_VALUES } from '@core/constants/statuses';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { PINCODE_PATTERN } from '@core/constants/pincode';
import { optionalPhoneSchema } from '@core/validation/phone';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { emailField, optionalTextField, searchField, textField, urlField, uuidField } from '@core/http/textValidation';

const optionalQueryBoolean = z.preprocess(
  (value) => (typeof value === 'boolean' ? String(value) : value),
  z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => (value === undefined ? undefined : value === 'true')),
);

export const UpdateUserProfileSchema = z.object({
  name: textField('Name', { max: 120 }).optional(),
  phone: optionalPhoneSchema.optional().nullable(),
  emailMarketingConsent: z.boolean().optional(),
  /** Phase 2 attach — URL from POST /api/uploads (users/avatar). */
  avatarUrl: urlField('Avatar URL', 255).optional().nullable(),
});

const ONE_YEAR_MS = 366 * 24 * 60 * 60 * 1000;

/**
 * Blocking needs a written reason (the person is told it) and may carry an end date, up to a year
 * ahead. Unblocking carries neither.
 */
export const UpdateUserStatusSchema = z
  .object({
    status: z.enum(USER_STATUS_VALUES),
    reason: textField('Reason', { min: 10, max: 500 }).optional(),
    blockedUntil: z.coerce.date().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.status === 'BLOCKED') {
      if (!value.reason) ctx.addIssue({ code: 'custom', path: ['reason'], message: 'A reason is required to block an account' });
      if (value.blockedUntil) {
        const ahead = value.blockedUntil.getTime() - Date.now();
        if (ahead <= 0) ctx.addIssue({ code: 'custom', path: ['blockedUntil'], message: 'The end date must be in the future' });
        if (ahead > ONE_YEAR_MS) ctx.addIssue({ code: 'custom', path: ['blockedUntil'], message: 'Block for at most one year, or leave the end date empty' });
      }
    } else if (value.reason || value.blockedUntil) {
      ctx.addIssue({ code: 'custom', path: ['reason'], message: 'A reason and end date apply only when blocking' });
    }
  });

export const GetUsersQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  roleId: uuidField('role ID').optional(),
  status: z.enum(USER_STATUS_VALUES).optional(),
  search: searchField(120),
  unlinkedOnly: optionalQueryBoolean,
  accountType: z.enum(['unlinked', 'vendor_linked']).optional(),
  emailVerified: optionalQueryBoolean,
  /** Admin list: only accounts carrying this tag, restricted or not, or signed in within a window. */
  tag: tagFilterQuery,
  restricted: optionalQueryBoolean,
  lastLoginFrom: z.coerce.date().optional().transform((value) => (value ? inclusiveReportFrom(value) : undefined)),
  lastLoginTo: z.coerce.date().optional().transform((value) => (value ? inclusiveReportTo(value) : undefined)),
  emailMarketingConsent: optionalQueryBoolean,
  createdFrom: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportFrom(value) : undefined)),
  createdTo: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportTo(value) : undefined)),
});

export const CreateAddressSchema = z.object({
  /** Who receives the parcel; the account holder's name when left out. */
  recipientName: textField('Recipient name', { max: 100 }).optional(),
  recipientPhone: optionalPhoneSchema.optional(),
  line1: textField('Address line 1', { max: 255 }),
  line2: optionalTextField('Address line 2', 255).nullable(),
  city: textField('City', { max: 100 }),
  state: textField('State', { max: 100 }),
  country: textField('Country', { max: 100 }).default('India'),
  pincode: z.string().trim().regex(PINCODE_PATTERN, ERROR_MESSAGES.PINCODE_INVALID),
  gstin: z
    .string()
    .trim()
    .max(20, 'GSTIN must be at most 20 characters')
    .optional()
    .nullable()
    .transform((v) => (v ? v.toUpperCase() : v)),
  isDefault: z.boolean().optional().default(false),
  deliveryInstructions: optionalTextField('Delivery instructions', 500).nullable(),
  // Optional device GPS fix. A 6-digit address can be saved when the browser
  // denies or fails geolocation; coordinates are stored when capture succeeds.
  lat: z.number().min(-90).max(90).optional().nullable(),
  lng: z.number().min(-180).max(180).optional().nullable(),
});

export const UpdateAddressSchema = CreateAddressSchema.partial();

export const AdminCreateUserSchema = z
  .object({
    name: textField('Name', { max: 120 }),
    email: emailField('Email address').toLowerCase(),
    phone: optionalPhoneSchema.optional().nullable(),
    onboardingMode: z.enum(['INVITE', 'PASSWORD']).default('INVITE'),
    password: newPassword.optional(),
    emailVerified: z.boolean().optional().default(false),
    mustChangePassword: z.boolean().optional(),
    restoreIfDeleted: z.boolean().optional().default(false),
    initialAddress: CreateAddressSchema.optional(),
    emailMarketingConsent: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.onboardingMode === 'PASSWORD' && !data.password) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['password'],
        message: 'Password is required when setting an initial password',
      });
    }
  });

/** Assignable accounts for ticket / bug queues (must hold the requested manage permission). */
export const ListAssigneesQuerySchema = z.object({
  permission: z.enum([PERMISSIONS.TICKET_MANAGE, PERMISSIONS.BUG_REPORT_MANAGE]),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  search: searchField(120),
  /** When set with TICKET_MANAGE, also include that vendor's account. */
  vendorId: uuidField('vendor ID').optional(),
});

export type UpdateUserProfileRequest = z.infer<typeof UpdateUserProfileSchema>;
export type UpdateUserStatusRequest = z.infer<typeof UpdateUserStatusSchema>;
export type GetUsersQuery = z.infer<typeof GetUsersQuerySchema>;
export type AdminCreateUserRequest = z.infer<typeof AdminCreateUserSchema>;
export type ListAssigneesQuery = z.infer<typeof ListAssigneesQuerySchema>;
export type CreateAddressRequest = z.infer<typeof CreateAddressSchema>;
export type UpdateAddressRequest = z.infer<typeof UpdateAddressSchema>;

export const VendorOwnerCandidatesQuerySchema = GetUsersQuerySchema.pick({ page: true, limit: true, search: true }).extend({
  id: z.string().uuid().optional(),
});
