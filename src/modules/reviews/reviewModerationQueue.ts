import { z } from 'zod';
import { Op, where, fn, literal, col, type WhereOptions } from 'sequelize';
import { REVIEW_STATUS } from '@core/constants/statuses';
import { buildPaginationMeta, paginationOffset, pageLimitQuerySchema } from '@core/http/pagination';
import { Product } from '@database/models/product.model';
import { Review } from '@database/models/review.model';
import { User } from '@database/models/user.model';
import { serializePendingReview } from './reviewRevisions';

export const reviewQueueQuery = pageLimitQuerySchema.extend({
  search: z.string().trim().max(500).optional(),
  rating: z.coerce.number().int().min(1).max(5).optional(),
  submission: z.enum(['NEW', 'EDIT', 'FLAGGED']).optional(),
});

// Match the proposed values shown by serializePendingReview, even when an edit clears the title.
function proposed(field: 'title' | 'body' | 'rating') {
  return literal(`CASE WHEN "Review"."pendingRevision" IS NULL THEN "Review"."${field}"::text ELSE "Review"."pendingRevision"->>'${field}' END`);
}

/** New reviews, edits of approved ones, and reviews flagged by merchants or users, oldest first. */
export async function listPendingReviews(query: z.infer<typeof reviewQueueQuery>) {
  const filters: WhereOptions[] = [];
  if (query.rating) filters.push(where(proposed('rating'), Op.eq, String(query.rating)));
  if (query.submission === 'EDIT') filters.push({ pendingRevision: { [Op.ne]: null } });
  if (query.submission === 'NEW') filters.push({ pendingRevision: { [Op.is]: null } });
  if (query.submission === 'FLAGGED') filters.push({ flaggedReason: { [Op.ne]: null } });
  if (query.search) {
    const fields = [col('product.name'), col('user.name'), proposed('title'), proposed('body')];
    const term = query.search.toLowerCase();
    filters.push({ [Op.or]: fields.map(field => where(fn('strpos', fn('lower', field), term), Op.gt, 0)) });
  }
  const { rows, count } = await Review.findAndCountAll({
    where: {
      [Op.and]: filters,
      [Op.or]: [
        { status: REVIEW_STATUS.PENDING },
        { pendingRevision: { [Op.ne]: null } },
        { flaggedReason: { [Op.ne]: null } },
      ],
    },
    include: [
      { model: Product, as: 'product', attributes: ['id', 'name'] },
      { model: User, as: 'user', attributes: ['id', 'name'] },
    ],
    order: [['createdAt', 'ASC'], ['id', 'ASC']],
    limit: query.limit,
    offset: paginationOffset(query.page, query.limit),
    distinct: true,
    col: 'id',
  });
  return {
    reviews: rows.map((row) => serializePendingReview(row)),
    pagination: buildPaginationMeta(count, query.page, query.limit),
  };
}
