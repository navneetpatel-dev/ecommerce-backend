import { z } from 'zod';
import { pageLimitQuerySchema } from '@core/http/pagination';
import {
  SEARCH_AUTOCOMPLETE_MAX_QUERY_LENGTH,
  SEARCH_SUGGESTION_TYPE_VALUES,
  type SearchSuggestionType,
} from '@core/constants/search';
import { SEARCH_SORT_VALUES } from './searchSql';

export const SearchProductsQuerySchema = pageLimitQuerySchema.extend({
  // C-17: punctuation-only queries are answered with no results instead of 422 (search.service).
  q: z.string().trim().min(1).max(SEARCH_AUTOCOMPLETE_MAX_QUERY_LENGTH),
  categoryId: z.string().uuid().optional(),
  vendorId: z.string().uuid().optional(),
  sort: z.enum(SEARCH_SORT_VALUES).optional(),
  rating: z.coerce.number().min(0).max(5).optional(),
  minPrice: z.coerce.number().min(0).optional(),
  maxPrice: z.coerce.number().min(0).optional(),
  /** Only products with a variant in stock (B-23). */
  inStock: z
    .union([z.literal('true'), z.literal('false'), z.boolean()])
    .optional()
    .transform((value) => value === true || value === 'true'),
}).refine((query) => query.minPrice === undefined || query.maxPrice === undefined || query.minPrice <= query.maxPrice, {
  message: 'The minimum price cannot be more than the maximum price',
  path: ['minPrice'],
});

export const AutocompleteQuerySchema = z.object({
  // Too short or punctuation only → an empty list from the service, not 422 (C-17).
  q: z.string().trim().max(SEARCH_AUTOCOMPLETE_MAX_QUERY_LENGTH),
});

export type SearchProductsQuery = z.infer<typeof SearchProductsQuerySchema>;
export type AutocompleteQuery = z.infer<typeof AutocompleteQuerySchema>;

export type SearchSuggestionDto = {
  type: SearchSuggestionType;
  id: string;
  name: string;
  slug: string;
  /** Slash-separated category slug path for nested URLs. */
  path?: string | null;
  basePrice?: number;
  /** The GST-inclusive price customers see. */
  displayPrice?: number;
  imageUrl?: string;
  /** Present when a product match came from a variant SKU. */
  sku?: string | null;
};

export const SearchSuggestionTypeSchema = z.enum(SEARCH_SUGGESTION_TYPE_VALUES);
