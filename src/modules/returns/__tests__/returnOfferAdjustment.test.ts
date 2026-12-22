import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { CouponLineSnapshot } from '@database/models/order.model';
import { returnOfferLossPaise } from '../returnOfferAdjustment';

const offer: CouponLineSnapshot = {
  couponId: 'cart', type: 'PERCENTAGE', value: 12.37, maxDiscountCap: null, config: {},
  minQuantity: 2, minOrderValue: 250, vendorId: null, takenPaise: 0,
  lines: [
    { vendorId: 'a', productId: 'a', variantId: 'a', unitPaise: 21000, quantity: 2, discountPaise: 5196 },
    { vendorId: 'b', productId: 'b', variantId: 'b', unitPaise: 25252, quantity: 2, discountPaise: 6247 },
  ],
};

it('does not charge the buyer more when a sibling was cancelled before the return', () => {
  const before = returnOfferLossPaise(offer, new Map([['a', 1], ['b', 2]]), new Set(['a', 'b']));
  const after = returnOfferLossPaise(offer, new Map([['a', 1], ['b', 0]]), new Set(['a']));
  assert.equal(before, 0);
  assert.equal(after, before);
});

it('still recovers a discount lost through customer returns alone', () => {
  const kept = new Map([['a', 1], ['b', 0]]);
  assert.equal(returnOfferLossPaise(offer, kept, new Set(['a', 'b'])), 2598);
  assert.equal(returnOfferLossPaise({ ...offer, minQuantity: 4 }, kept, new Set(['a'])), 2598);
});
