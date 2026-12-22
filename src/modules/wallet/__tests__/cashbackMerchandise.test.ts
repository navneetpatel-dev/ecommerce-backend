import assert from 'node:assert/strict';
import { it } from 'node:test';
import { cashbackMerchandisePaise, estimateCashbackClawbackPaise } from '../cashbackBreakdown';

it('uses all delivered sellers for order-wide cashback and excludes cancelled and RTO parts', () => {
  const delivered = (taxableAmountPaise: number) => ({ status: 'DELIVERED' as const, taxableAmountPaise });
  const before = cashbackMerchandisePaise([
    delivered(34144), delivered(35850), delivered(36534),
    { status: 'CANCELLED', taxableAmountPaise: 40000 },
    { status: 'RETURNED', taxableAmountPaise: 23000 },
  ]);
  assert.equal(before, 106528);
  const returned = 17072;
  assert.equal(cashbackMerchandisePaise([delivered(17072), delivered(35850), delivered(36534)]) + returned, before);
  const amount = estimateCashbackClawbackPaise({
    cashbackCreditedAt: new Date(), cashbackBreakdown: null, pendingCashbackAmount: 116.60,
  }, {
    variantId: 'first', returnQuantity: 1, refundMerchandisePaise: returned, orderMerchandiseBeforePaise: before,
  });
  assert.equal(amount, 1869);
});
