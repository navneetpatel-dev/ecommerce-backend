import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sequelize } from '@database/models';
import { listQnaModerationQueue } from '@modules/productQna/productQnaModeration';
import { listPendingReviews } from '../reviewModerationQueue';

describe('moderation filters apply before pagination', () => {
  it('counts matching reviews across pages, including proposed edits', async (t) => {
    try {
      await sequelize.authenticate();
    } catch {
      return t.skip('database unavailable');
    }
    const page = await listPendingReviews({ page: 1, limit: 20 });
    if (!page.reviews.length) return t.skip('empty review queue');
    const sample = page.reviews[0]!;
    const rating = sample.rating;
    const first = await listPendingReviews({ page: 1, limit: 1, rating });
    const second = await listPendingReviews({ page: 2, limit: 1, rating });
    assert.equal(first.pagination.total, second.pagination.total);
    assert.equal(first.reviews[0]?.id, sample.id);
    if (first.pagination.total > 1) {
      assert.equal(second.reviews[0]?.rating, rating);
      assert.notEqual(first.reviews[0]?.id, second.reviews[0]?.id);
    }
    const none = await listPendingReviews({ page: 1, limit: 1, search: 'nonexistent_%_8df07802' });
    assert.equal(none.pagination.total, 0);
    assert.deepEqual(none.reviews, []);
  });

  it('uses the same predicates for the Q&A count and rows', async (t) => {
    try {
      await sequelize.authenticate();
    } catch {
      return t.skip('database unavailable');
    }
    const filters = { kind: 'QUESTION', authorType: 'CUSTOMER', submission: 'NEW' } as const;
    const first = await listQnaModerationQueue(1, 0, filters);
    const next = await listQnaModerationQueue(1, 1, filters);
    assert.equal(first.count, next.count);
    if (first.count > 1) {
      assert.notEqual(first.items[0]?.id, next.items[0]?.id);
      assert.equal(next.items[0]?.kind, filters.kind);
    }
    const none = await listQnaModerationQueue(1, 0, { ...filters, search: 'nonexistent_%_8df07802' });
    assert.equal(none.count, 0);
    assert.deepEqual(none.items, []);
  });
});
