import { z } from 'zod';
import { Op } from 'sequelize';
import { sequelize } from '@database/models';
import { Review } from '@database/models/review.model';
import { ProductQuestion } from '@database/models/productQuestion.model';
import { ProductAnswer } from '@database/models/productAnswer.model';
import { User } from '@database/models/user.model';
import { NotFoundError } from '@core/errors';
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
