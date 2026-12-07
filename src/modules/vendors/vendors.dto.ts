import { tagFilterQuery } from '@modules/adminTags/adminTags.dto';
import { inclusiveReportFrom, inclusiveReportTo } from '@modules/reports/engine/queryHelpers';
import { CompleteBankDetailsSchema } from './vendorBankDetails';
import { optionalGstin, optionalPincode } from '@core/validation/creationFields';
import { newPassword } from '@core/validation/creationFields';
import { emailField, optionalTextField, searchField, textField, urlField, uuidField } from '@core/http/textValidation';
import { z } from 'zod';
import {
  PAYMENT_METHOD_VALUES,
  PAYOUT_FREQUENCY_VALUES,
  VENDOR_DOCUMENT_TYPE_VALUES,
  VENDOR_ENTITY_TYPE_VALUES,
  VENDOR_STATUS_VALUES,
  WALLET_PAYMENT_METHOD,
} from '@core/constants/statuses';
import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '@core/constants/http';
import { optionalPhoneSchema } from '@core/validation/phone';

const optionalQueryBoolean = z.preprocess(
  (value) => (typeof value === 'boolean' ? String(value) : value),
  z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => (value === undefined ? undefined : value === 'true')),
);

export const RegisterVendorSchema = z.object({
  businessName: textField('Business name', { max: 255 }),
  entityType: z.enum(VENDOR_ENTITY_TYPE_VALUES),
  categoryIds: z
    .array(uuidField('category ID'))
    .min(1, 'Select at least one category')
    .transform((ids) => [...new Set(ids)].sort()),
  gstNumber: optionalGstin,
  state: textField('State', { min: 2, max: 100 }).optional(),
  bankDetails: CompleteBankDetailsSchema,
  description: optionalTextField('Description', 2000),
  /** Optional soft-check fields (not stored separately; mirrored into bankDetails when present). */
  panHolderName: optionalTextField('PAN holder name', 120),
  bankAccountHolderName: optionalTextField('Account holder name', 120),
});

export const SignupVendorSchema = RegisterVendorSchema.extend({
  name: textField('Name', { max: 120 }),
  email: emailField('Email address').toLowerCase(),
  password: newPassword,
});
export type SignupVendorRequest = z.infer<typeof SignupVendorSchema>;

export const UpdateVendorSchema = z.object({
  businessName: textField('Business name', { max: 255 }).optional(),
  entityType: z.enum(VENDOR_ENTITY_TYPE_VALUES).optional(),
  categoryIds: z.array(uuidField('category ID')).min(1, 'Select at least one category').optional(),
  gstNumber: optionalGstin,
  state: textField('State', { min: 2, max: 100 }).optional(),
  addressLine1: optionalTextField('Address line 1', 255).nullable(),
  city: optionalTextField('City', 100).nullable(),
  pincode: optionalPincode.nullable(),
  bankDetails: z.record(z.string(), z.unknown()).optional(),
  description: optionalTextField('Description', 2000),
  logoUrl: urlField('Logo URL', 255).optional(),
  bannerUrl: urlField('Banner URL', 255).optional(),
  /** Optional override of platform returnShippingFee (rupees). Null clears override. */
  returnShippingFee: z.number().min(0).nullable().optional(),
  codEnabled: z.boolean().optional(),
  /** Per-vendor commission rate override (%). Lets an admin change an already-approved vendor's rate later. */
  commissionRate: z
    .number()
    .min(0)
    .max(100)
    .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-8, 'Commission rate must have at most two decimal places')
    .nullable()
    .optional(),
  /**
   * Vendor's preferred payout cadence. A payout run (POST /payouts/process) settles only
   * deliveries before the later-ending of the platform cycle and this preference, so a
   * vendor can ask to be paid less often than the platform default, never more often.
   */
  payoutFrequency: z.enum(PAYOUT_FREQUENCY_VALUES).nullable().optional(),
});

export const ApproveVendorSchema = z.object({
  commissionRate: z
    .number()
    .min(0)
    .max(100)
    .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-8, 'Commission rate must have at most two decimal places')
    .optional(),
});

export const RejectVendorSchema = z.object({
  reason: textField('Reason', { max: 500 }),
});

const SUSPENSION_MAX_MS = 366 * 24 * 60 * 60 * 1000;

/** A written reason (the store is told it) and an optional end date, up to a year ahead. */
export const SuspendVendorSchema = z
  .object({
    reason: textField('Reason', { min: 10, max: 500 }),
    cancelActiveOrders: z.boolean().optional().default(false),
    suspendedUntil: z.coerce.date().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.suspendedUntil) return;
    const ahead = value.suspendedUntil.getTime() - Date.now();
    if (ahead <= 0) ctx.addIssue({ code: 'custom', path: ['suspendedUntil'], message: 'The end date must be in the future' });
    if (ahead > SUSPENSION_MAX_MS) ctx.addIssue({ code: 'custom', path: ['suspendedUntil'], message: 'Suspend for at most one year, or leave the end date empty' });
  });

export const GetVendorsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  /** Admin list: only stores carrying this tag, restricted or not, or whose suspension ends by a date. */
  tag: tagFilterQuery,
  restricted: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean().optional()),
  suspendedUntilBefore: z.coerce.date().optional(),
  status: z.enum(VENDOR_STATUS_VALUES).optional(),
  entityType: z.enum(VENDOR_ENTITY_TYPE_VALUES).optional(),
  kycVerified: optionalQueryBoolean,
  codEnabled: optionalQueryBoolean,
  payoutFrequency: z.enum(PAYOUT_FREQUENCY_VALUES).optional(),
  state: optionalTextField('State', 100),
  createdFrom: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportFrom(value) : undefined)),
  createdTo: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportTo(value) : undefined)),
  search: searchField(120),
});

export const VendorDirectoryQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  search: searchField(120),
  /** Look up one approved vendor by id (the picker resolves the name of an already-selected vendor). */
  id: uuidField('vendor ID').optional(),
});

export const UploadDocumentSchema = z.object({
  type: z.enum(VENDOR_DOCUMENT_TYPE_VALUES),
  url: urlField('Document URL', 255),
});

export const RejectDocumentSchema = z.object({
  reason: textField('Reason', { max: 500 }),
});

export const ResolveDocumentsQuerySchema = z.object({
  entityType: z.enum(VENDOR_ENTITY_TYPE_VALUES),
  categoryIds: z
    .union([z.string().max(2000), z.array(z.string().max(64)).max(50)])
    .optional()
    .transform((value) => {
      if (!value) return [] as string[];
      const raw = Array.isArray(value) ? value : value.split(',');
      return raw.map((part) => part.trim()).filter(Boolean);
    }),
});

export const AdminCreateVendorOwnerSchema = z
  .object({
    name: textField('Owner name', { max: 120 }),
    email: emailField('Owner email').toLowerCase(),
    phone: optionalPhoneSchema.optional().nullable(),
    onboardingMode: z.enum(['INVITE', 'PASSWORD']).default('INVITE'),
    password: newPassword.optional(),
    emailVerified: z.boolean().optional().default(false),
    mustChangePassword: z.boolean().optional(),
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

export const AdminCreateVendorSchema = RegisterVendorSchema.extend({
  bankDetails: CompleteBankDetailsSchema,
  ownerMode: z.enum(['NEW_USER', 'EXISTING_USER']),
  existingUserId: uuidField('user ID').optional(),
  owner: AdminCreateVendorOwnerSchema.optional(),
  addressLine1: optionalTextField('Address line 1', 255).nullable(),
  city: optionalTextField('City', 100).nullable(),
  pincode: optionalPincode.nullable(),
  returnShippingFee: z.number().min(0).nullable().optional(),
  codEnabled: z.boolean().optional(),
  commissionRate: z
    .number()
    .min(0)
    .max(100)
    .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-8, 'Commission rate must have at most two decimal places')
    .nullable()
    .optional(),
  payoutFrequency: z.enum(PAYOUT_FREQUENCY_VALUES).nullable().optional(),
}).superRefine((data, ctx) => {
  if (data.ownerMode === 'EXISTING_USER' && !data.existingUserId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['existingUserId'],
      message: 'Select an existing customer account',
    });
  }
  if (data.ownerMode === 'NEW_USER' && !data.owner) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['owner'],
      message: 'Owner account details are required',
    });
  }
});

const optionalAnalyticsUuid = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().uuid().optional(),
);

const optionalAnalyticsPaymentMethod = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.enum([...PAYMENT_METHOD_VALUES, WALLET_PAYMENT_METHOD]).optional(),
);

/** Query for GET /vendors/dashboard/analytics & GET /vendors/:id/dashboard/analytics. */
export const VendorAnalyticsQuerySchema = z.object({
  from: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportFrom(value) : undefined)),
  to: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportTo(value) : undefined)),
  windowDays: z.coerce.number().int().min(1).max(365).optional(),
  categoryId: optionalAnalyticsUuid,
  paymentMethod: optionalAnalyticsPaymentMethod,
  sortBy: z.enum(['revenue', 'units']).default('revenue'),
});

export type RegisterVendorRequest = z.infer<typeof RegisterVendorSchema>;
export type AdminCreateVendorRequest = z.infer<typeof AdminCreateVendorSchema>;
export type UpdateVendorRequest = z.infer<typeof UpdateVendorSchema>;
export type ApproveVendorRequest = z.infer<typeof ApproveVendorSchema>;
export type RejectVendorRequest = z.infer<typeof RejectVendorSchema>;
export type SuspendVendorRequest = z.infer<typeof SuspendVendorSchema>;
export type GetVendorsQuery = z.infer<typeof GetVendorsQuerySchema>;
export type VendorDirectoryQuery = z.infer<typeof VendorDirectoryQuerySchema>;
export type UploadDocumentRequest = z.infer<typeof UploadDocumentSchema>;
export type RejectDocumentRequest = z.infer<typeof RejectDocumentSchema>;
export type ResolveDocumentsQuery = z.infer<typeof ResolveDocumentsQuerySchema>;
export type VendorAnalyticsQuery = z.infer<typeof VendorAnalyticsQuerySchema>;
