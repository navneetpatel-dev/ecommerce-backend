import assert from 'node:assert/strict';
import { it } from 'node:test';
import { LIVE_STOCK_CHECK } from '../../../../scripts/seed/verify';
import { rows, SKIP_ON_DEV_DB } from '../../../testHelpers/catalogFixtures';

it('requires stocked seed products and accepts sold-out store listings only with an active option', { skip: SKIP_ON_DEV_DB }, async () => {
  const violations = await rows(`WITH products AS (
    SELECT id, creator AS "createdBy", 'LIVE' AS status, NULL AS "deletedAt", false AS "aboveMrp"
    FROM (VALUES (1, NULL), (2, NULL), (3, 7), (4, 7), (5, 7), (6, NULL)) p(id, creator)
  ), product_variants ("productId", stock, "deletedAt") AS (
    VALUES (1, 0, NULL), (1, 2, 1), (2, 0, NULL), (2, 2, NULL), (3, 0, NULL), (4, 1, 1), (5, -1, NULL)
  ) ${LIVE_STOCK_CHECK} ORDER BY p.id`);
  assert.deepEqual(violations.map((row) => row.id), [1, 4, 5, 6]);
});
