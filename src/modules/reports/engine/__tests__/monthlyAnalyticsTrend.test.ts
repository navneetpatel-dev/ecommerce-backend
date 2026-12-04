import assert from 'node:assert/strict';
import test from 'node:test';
import { groupAnalyticsTrendByMonth } from '../monthlyAnalyticsTrend';

test('groups filtered IST day rows into calendar months using integer paise', () => {
  assert.deepEqual(
    groupAnalyticsTrendByMonth([
      { date: '2026-11-29', revenuePaise: '199', count: '1' },
      { date: '2026-11-30', revenuePaise: '102', count: '2' },
      { date: '2026-12-01', revenuePaise: '0' },
      { date: '2027-01-01', revenuePaise: '75' },
    ]),
    [
      { date: '2026-11-01', revenuePaise: 301, count: 3 },
      { date: '2026-12-01', revenuePaise: 0, count: 0 },
      { date: '2027-01-01', revenuePaise: 75, count: 0 },
    ],
  );
});
