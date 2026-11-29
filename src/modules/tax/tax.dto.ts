import { z } from 'zod';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { ADMIN_NOTE_LIMITS, PRODUCT_FIELD_LIMITS } from '@core/constants/product';
import { HSN_CODE_PATTERN } from '@core/constants/tax';
import { pageLimitQuerySchema } from '@core/http/pagination';

const emptyToNull = (value: unknown) => (typeof value === 'string' && value.trim() === '' ? null : value);

/** A GST percentage: 0 to 100, at most two decimals (the database keeps two). */
const gstPercent = z
  .number()
  .min(0)
  .max(100)
  .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-9, 'Use at most two decimals');

const hsnCode = z.preprocess(
  emptyToNull,
  z.string().trim().regex(HSN_CODE_PATTERN, ERROR_MESSAGES.TAX_HSN_INVALID).nullable().optional(),
);

/** Optional per-piece price band: both fields set, or neither. */
const priceBandFields = {
  /** Per-piece value in ₹ above which `gstPercentageAbove` applies. */
  priceBandThreshold: z.number().positive().max(PRODUCT_FIELD_LIMITS.PRICE_MAX).nullable().optional(),
  gstPercentageAbove: gstPercent.nullable().optional(),
};

function assertPriceBand(
  data: { priceBandThreshold?: number | null; gstPercentageAbove?: number | null },
  ctx: z.RefinementCtx,
) {
  const hasThreshold = data.priceBandThreshold != null;
  const hasRate = data.gstPercentageAbove != null;
  if (hasThreshold !== hasRate) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [hasThreshold ? 'gstPercentageAbove' : 'priceBandThreshold'],
      message: 'Set both the price threshold and the GST % above it, or neither',
    });
  }
}

/** Why the rules change: recorded, and sent to the vendors whose listings are re-rated. */
const reason = z.string().trim().min(ADMIN_NOTE_LIMITS.MIN).max(ADMIN_NOTE_LIMITS.MAX);

const newRule = z.object({
  /** Empty: the platform default rule. */
  categoryId: z.string().uuid().nullable().optional(),
  hsnCode,
  gstPercentage: gstPercent,
  ...priceBandFields,
});

/** A change may name one band field: clearing it clears the pair (the service checks the result). */
const ruleChanges = z.object({
  /** `null`: make this the platform default rule. */
  categoryId: z.string().uuid().nullable().optional(),
  hsnCode,
  gstPercentage: gstPercent.optional(),
  ...priceBandFields,
});

export const CreateTaxRuleSchema = newRule.extend({ reason }).superRefine(assertPriceBand);
export const UpdateTaxRuleSchema = ruleChanges.extend({ reason });
export const DeleteTaxRuleSchema = z.object({ reason });

/** The rules list: server-side filters so totals and pages are right. */
export const TaxRuleListQuerySchema = pageLimitQuerySchema.extend({
  search: z.string().trim().max(100).optional(),
  gstPercentage: z.coerce.number().min(0).max(100).optional(),
  hasBand: z.enum(['YES', 'NO']).optional(),
  scope: z.enum(['default', 'category']).optional(),
  categoryId: z.string().uuid().optional(),
});

export const EffectiveRuleQuerySchema = z.object({ categoryId: z.string().uuid() });

export const DeleteTaxRuleQuerySchema = z.object({
  /** Needed to delete the default rule (it changes the GST of every category without its own rule). */
  force: z.enum(['true', 'false']).optional(),
});

/** A rule change being considered, to show what it would take off sale before it is saved. */
export const TaxRuleImpactSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), rule: newRule.superRefine(assertPriceBand) }),
  z.object({ action: z.literal('update'), ruleId: z.string().uuid(), rule: ruleChanges }),
  z.object({ action: z.literal('delete'), ruleId: z.string().uuid() }),
]);
export type TaxRuleImpactRequest = z.infer<typeof TaxRuleImpactSchema>;

export type CreateTaxRuleRequest = z.infer<typeof CreateTaxRuleSchema>;
export type UpdateTaxRuleRequest = z.infer<typeof UpdateTaxRuleSchema>;
export type TaxRuleListQuery = z.infer<typeof TaxRuleListQuerySchema>;
