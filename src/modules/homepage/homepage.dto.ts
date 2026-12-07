import { z } from 'zod';
import {
  PROMO_BANNER_LINK_TYPE,
  PROMO_BANNER_LINK_TYPE_VALUES,
  PROMO_BANNER_STATUS_VALUES,
} from '@core/constants/statuses';
import { pageLimitQuerySchema } from '@core/http/pagination';
import { inclusiveReportFrom, inclusiveReportTo } from '@modules/reports/engine/queryHelpers';

export const PROMO_BANNER_TITLE_MAX_LENGTH = 200;
export const PROMO_BANNER_LINK_URL_MAX_LENGTH = 255;

export function isValidBannerLinkUrl(value: string): boolean {
  if (!value || /\s/.test(value) || Array.from(value).some((character) => character.charCodeAt(0) < 32)) return false;
  if (value.startsWith('/')) {
    return !value.startsWith('//');
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const optionalUuid = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z.string().uuid().nullable().optional(),
);

const optionalUrl = z.preprocess(
  (value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  },
  z
    .string()
    .max(
      PROMO_BANNER_LINK_URL_MAX_LENGTH,
      `linkUrl must be at most ${PROMO_BANNER_LINK_URL_MAX_LENGTH} characters`,
    )
    .refine(isValidBannerLinkUrl, {
      message: 'linkUrl must be a valid http(s) URL or a relative path starting with /',
    })
    .nullable()
    .optional(),
);

const optionalDate = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z.coerce.date().nullable().optional(),
);

export const CreatePromoBannerSchema = z
  .object({
    title: z.string().trim().min(1).max(PROMO_BANNER_TITLE_MAX_LENGTH),
    imageUrl: z.string().trim().max(2048).url(),
    linkType: z.enum(PROMO_BANNER_LINK_TYPE_VALUES),
    linkTargetId: optionalUuid,
    linkUrl: optionalUrl,
    startDate: optionalDate,
    endDate: optionalDate,
    status: z.enum(PROMO_BANNER_STATUS_VALUES).optional(),
    priority: z.coerce.number().int().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.linkType === PROMO_BANNER_LINK_TYPE.URL) {
      if (!data.linkUrl) {
        ctx.addIssue({ code: 'custom', path: ['linkUrl'], message: 'linkUrl is required for URL banners' });
      }
    } else if (!data.linkTargetId) {
      ctx.addIssue({
        code: 'custom',
        path: ['linkTargetId'],
        message: 'linkTargetId is required for PRODUCT/CATEGORY/VENDOR banners',
      });
    }
  });

export const UpdatePromoBannerSchema = z
  .object({
    title: z.string().trim().min(1).max(PROMO_BANNER_TITLE_MAX_LENGTH).optional(),
    imageUrl: z.string().trim().max(2048).url().optional(),
    linkType: z.enum(PROMO_BANNER_LINK_TYPE_VALUES).optional(),
    linkTargetId: optionalUuid,
    linkUrl: optionalUrl,
    startDate: optionalDate,
    endDate: optionalDate,
    status: z.enum(PROMO_BANNER_STATUS_VALUES).optional(),
    priority: z.coerce.number().int().optional(),
  })
  .superRefine((data, ctx) => {
    const linkType = data.linkType;
    if (!linkType) return;
    if (linkType === PROMO_BANNER_LINK_TYPE.URL) {
      if (data.linkUrl === null || data.linkUrl === undefined) {
        ctx.addIssue({ code: 'custom', path: ['linkUrl'], message: 'linkUrl is required for URL banners' });
      }
    } else if (data.linkTargetId === null || data.linkTargetId === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['linkTargetId'],
        message: 'linkTargetId is required for PRODUCT/CATEGORY/VENDOR banners',
      });
    }
  });

export const PromoBannerListQuerySchema = pageLimitQuerySchema.extend({
  search: z.string().trim().max(120).optional(),
  status: z.enum(PROMO_BANNER_STATUS_VALUES).optional(),
  linkType: z.enum(PROMO_BANNER_LINK_TYPE_VALUES).optional(),
  hasImage: z.enum(['WITH_IMAGE', 'NO_IMAGE']).optional(),
  startFrom: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportFrom(value) : undefined)),
  endTo: z.coerce
    .date()
    .optional()
    .transform((value) => (value ? inclusiveReportTo(value) : undefined)),
});

export type PromoBannerListQuery = z.infer<typeof PromoBannerListQuerySchema>;
export type CreatePromoBannerRequest = z.infer<typeof CreatePromoBannerSchema>;
export type UpdatePromoBannerRequest = z.infer<typeof UpdatePromoBannerSchema>;
