import assert from 'node:assert/strict';
import { it } from 'node:test';
import { MarkPayoutPaidSchema } from '../payouts.dto';

it('compares the payment timestamp with request time even after a long uptime', (t) => {
  const now = Date.now() + 86_400_000;
  t.mock.method(Date, 'now', () => now);
  const payment = { paymentMethod: 'NEFT', paymentReferenceNumber: 'TEST-123' };
  const accepts = (ms: number) =>
    MarkPayoutPaidSchema.safeParse({ ...payment, paidAt: new Date(ms).toISOString() }).success;
  assert.equal(accepts(now - 2000), true);
  assert.equal(accepts(now), true);
  assert.equal(accepts(now + 1000), false);
  assert.equal(MarkPayoutPaidSchema.safeParse(payment).success, true);
});
