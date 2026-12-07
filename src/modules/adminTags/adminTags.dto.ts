import { z } from 'zod';

export const MAX_TAGS_PER_ENTITY = 10;

/** Lower-case words joined by hyphens: `high-volume`, `watch`. Spaces and capitals are tidied rather than refused. */
const tag = z
  .string()
  .trim()
  .transform((value) => value.toLowerCase().replace(/\s+/g, '-'))
  .pipe(z.string().regex(/^[a-z0-9][a-z0-9-]{0,29}$/, 'Use up to 30 letters, numbers or hyphens'));

/** The `tag` filter on the user and vendor lists. */
export const tagFilterQuery = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,29}$/, 'Use a tag as it is written on the record')
  .optional();

export const ReplaceTagsSchema = z
  .object({ tags: z.array(tag).max(MAX_TAGS_PER_ENTITY, `At most ${MAX_TAGS_PER_ENTITY} tags`) })
  .strict()
  .transform((value) => ({ tags: [...new Set(value.tags)] }));

export const TagSuggestionsQuerySchema = z
  .object({
    entityType: z.enum(['user', 'vendor']).transform((kind) => (kind === 'user' ? ('USER' as const) : ('VENDOR' as const))),
    q: z.string().trim().max(30, 'Tag query must be at most 30 characters').optional(),
  })
  .strict();

export type ReplaceTagsRequest = z.infer<typeof ReplaceTagsSchema>;
