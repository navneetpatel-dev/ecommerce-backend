import { z } from 'zod';
import { Op } from 'sequelize';
import { sequelize } from '@database/models';
import { Product } from '@database/models/product.model';
import { Review } from '@database/models/review.model';
import { ProductQuestion } from '@database/models/productQuestion.model';
import { ProductAnswer } from '@database/models/productAnswer.model';
import { User } from '@database/models/user.model';
import { NotFoundError } from '@core/errors';
import { buildPaginationMeta, paginationOffset, type PaginationMeta } from '@core/http/pagination';
import { logAudit } from '@modules/audit/audit.service';
import { recalculateProductRating } from '@modules/reviews/productRating';
import { assertNotSuperAdmin } from './adminTarget';
import { adminReason } from './userControls.dto';

/**
 * HIDE takes the content off the public pages (it can be approved again); UNVERIFY sends it back to the moderation
 * queue as if just posted; DELETE removes it (kept in the database, never shown).
 */
export const ModerateContentSchema = z
  .object({ action: z.enum(['HIDE', 'UNVERIFY', 'DELETE']), scope: z.enum(['ALL', 'REVIEWS', 'QNA']).default('ALL'), reason: adminReason })
  .strict();
export type ModerateContentRequest = z.infer<typeof ModerateContentSchema>;

export type ModerationCounts = { reviews: number; questions: number; answers: number };

export const ContentItemsQuerySchema = z
  .object({
    kind: z.enum(['REVIEWS', 'QUESTIONS', 'ANSWERS']).default('REVIEWS'),
    status: z.enum(['PENDING', 'APPROVED', 'PUBLISHED', 'REJECTED']).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(10),
  })
  .strict();

export type ContentItemsQuery = z.infer<typeof ContentItemsQuerySchema>;

export type CustomerContentItem = {
  id: string;
  kind: 'REVIEW' | 'QUESTION' | 'ANSWER';
  rawKind: 'QUESTION' | 'ANSWER' | null;
  productId: string | null;
  productName: string | null;
  productSlug: string | null;
  rating: number | null;
  title: string | null;
  text: string;
  questionId: string | null;
  questionText: string | null;
  media: unknown[];
  vendorResponse: string | null;
  flaggedReason: string | null;
  status: string;
  isEdit: boolean;
  createdAt: Date;
};

/** Paginated list of reviews, questions, or answers posted by a customer. */
export async function listCustomerContentItems(
  userId: string,
  query: ContentItemsQuery,
): Promise<{ items: CustomerContentItem[]; pagination: PaginationMeta }> {
  if (!(await User.findByPk(userId, { attributes: ['id'] }))) throw new NotFoundError('User');
  const { kind, status, page, limit } = query;
  const offset = paginationOffset(page, limit);

  if (kind === 'REVIEWS') {
    const reviewStatus = status === 'PUBLISHED' ? 'APPROVED' : status;
    const where: Record<string, unknown> = { userId };
    if (reviewStatus) where.status = reviewStatus;
    const { rows, count } = await Review.findAndCountAll({
      where,
      attributes: [
        'id',
        'productId',
        'rating',
        'title',
        'body',
        'media',
        'vendorResponse',
        'flaggedReason',
        'status',
        'pendingRevision',
        'createdAt',
      ],
      include: [{ model: Product, as: 'product', attributes: ['id', 'name', 'slug'], required: false }],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      limit,
      offset,
    });
    const items: CustomerContentItem[] = rows.map((row) => {
      const prod = (row as Review & { product?: { id: string; name: string; slug: string } | null }).product;
      return {
        id: row.id,
        kind: 'REVIEW',
        rawKind: null,
        productId: row.productId,
        productName: prod?.name ?? null,
        productSlug: prod?.slug ?? null,
        rating: row.rating,
        title: row.title ?? null,
        text: row.body ?? '',
        questionId: null,
        questionText: null,
        media: Array.isArray(row.media) ? row.media : [],
        vendorResponse: row.vendorResponse ?? null,
        flaggedReason: row.flaggedReason ?? null,
        status: row.status,
        isEdit: Boolean(row.pendingRevision),
        createdAt: row.createdAt,
      };
    });
    return { items, pagination: buildPaginationMeta(count, page, limit) };
  }

  if (kind === 'QUESTIONS') {
    const qnaStatus = status === 'APPROVED' ? 'PUBLISHED' : status;
    const where: Record<string, unknown> = { userId };
    if (qnaStatus) where.status = qnaStatus;
    const { rows, count } = await ProductQuestion.findAndCountAll({
      where,
      attributes: ['id', 'productId', 'question', 'status', 'pendingRevision', 'createdAt'],
      include: [{ model: Product, as: 'product', attributes: ['id', 'name', 'slug'], required: false }],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      limit,
      offset,
    });
    const items: CustomerContentItem[] = rows.map((row) => {
      const prod = (row as ProductQuestion & { product?: { id: string; name: string; slug: string } | null }).product;
      return {
        id: row.id,
        kind: 'QUESTION',
        rawKind: 'QUESTION',
        productId: row.productId,
        productName: prod?.name ?? null,
        productSlug: prod?.slug ?? null,
        rating: null,
        title: null,
        text: row.question,
        questionId: null,
        questionText: null,
        media: [],
        vendorResponse: null,
        flaggedReason: null,
        status: row.status,
        isEdit: Boolean(row.pendingRevision),
        createdAt: row.createdAt,
      };
    });
    return { items, pagination: buildPaginationMeta(count, page, limit) };
  }

  const qnaStatus = status === 'APPROVED' ? 'PUBLISHED' : status;
  const where: Record<string, unknown> = { authorId: userId, authorType: 'CUSTOMER' };
  if (qnaStatus) where.status = qnaStatus;
  const { rows, count } = await ProductAnswer.findAndCountAll({
    where,
    attributes: ['id', 'questionId', 'answer', 'status', 'pendingRevision', 'createdAt'],
    include: [
      {
        model: ProductQuestion,
        as: 'question',
        attributes: ['id', 'question', 'productId'],
        required: false,
        include: [{ model: Product, as: 'product', attributes: ['id', 'name', 'slug'], required: false }],
      },
    ],
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    limit,
    offset,
  });
  const items: CustomerContentItem[] = rows.map((row) => {
    const q = (
      row as ProductAnswer & {
        question?: { id: string; question: string; productId: string; product?: { id: string; name: string; slug: string } | null } | null;
      }
    ).question;
    return {
      id: row.id,
      kind: 'ANSWER',
      rawKind: 'ANSWER',
      productId: q?.productId ?? null,
      productName: q?.product?.name ?? null,
      productSlug: q?.product?.slug ?? null,
      rating: null,
      title: null,
      text: row.answer,
      questionId: row.questionId,
      questionText: q?.question ?? null,
      media: [],
      vendorResponse: null,
      flaggedReason: null,
      status: row.status,
      isEdit: Boolean(row.pendingRevision),
      createdAt: row.createdAt,
    };
  });
  return { items, pagination: buildPaginationMeta(count, page, limit) };
}

const STATUS = { HIDE: { review: 'REJECTED', qna: 'REJECTED' }, UNVERIFY: { review: 'PENDING', qna: 'PENDING' } } as const;

/** How much of this customer's content an action would touch, so the admin sees it before confirming. */
export async function contentCounts(userId: string): Promise<ModerationCounts> {
  if (!(await User.findByPk(userId, { attributes: ['id'] }))) throw new NotFoundError('User');
  const [reviews, questions, answers] = await Promise.all([
    Review.count({ where: { userId } }),
    ProductQuestion.count({ where: { userId } }),
    ProductAnswer.count({ where: { authorId: userId, authorType: 'CUSTOMER' } }),
  ]);
  return { reviews, questions, answers };
}

/** Moderates everything a customer has posted in one action: their reviews, their questions and their answers. */
export async function moderateCustomerContent(userId: string, data: ModerateContentRequest, actor: { id: string }): Promise<ModerationCounts> {
  await assertNotSuperAdmin(userId);
  return sequelize.transaction(async (t) => {
    if (!(await User.findByPk(userId, { attributes: ['id'], transaction: t }))) throw new NotFoundError('User');
    const done: ModerationCounts = { reviews: 0, questions: 0, answers: 0 };
    const touchReviews = data.scope !== 'QNA';
    const touchQna = data.scope !== 'REVIEWS';

    if (touchReviews) {
      const reviews = await Review.findAll({ where: { userId }, transaction: t, lock: t.LOCK.UPDATE });
      for (const review of reviews) {
        if (data.action === 'DELETE') await review.update({ deletedBy: actor.id }, { transaction: t, silent: true }).then(() => review.destroy({ transaction: t }));
        else await review.update({ status: STATUS[data.action].review, pendingRevision: null }, { transaction: t });
        done.reviews += 1;
      }
      // Ratings count only approved reviews, so every product they were on is recounted.
      for (const productId of new Set(reviews.map((review) => review.productId))) await recalculateProductRating(productId, t);
    }

    if (touchQna) {
      const questions = await ProductQuestion.findAll({ where: { userId }, transaction: t, lock: t.LOCK.UPDATE });
      for (const question of questions) {
        if (data.action === 'DELETE') await question.destroy({ transaction: t });
        else await question.update({ status: STATUS[data.action].qna, pendingRevision: null }, { transaction: t });
        done.questions += 1;
      }
      const answers = await ProductAnswer.findAll({ where: { authorId: userId, authorType: 'CUSTOMER', ...(data.action === 'DELETE' ? {} : { status: { [Op.ne]: STATUS[data.action].qna } }) }, transaction: t });
      for (const answer of answers) {
        if (data.action === 'DELETE') await answer.destroy({ transaction: t });
        else await answer.update({ status: data.action === 'HIDE' ? 'REJECTED' : 'PENDING', pendingRevision: null }, { transaction: t });
        done.answers += 1;
      }
    }

    await logAudit({
      actorId: actor.id,
      action: 'USER_CONTENT_MODERATED',
      entityType: 'User',
      entityId: userId,
      metadata: { userId, action: data.action, scope: data.scope, reason: data.reason, counts: done },
      transaction: t,
    });
    return done;
  });
}
