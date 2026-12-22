import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import '@database/models';
import type { SubOrder } from '@database/models/subOrder.model';
import { PAYMENT_STATUS, REFUND_STATUS } from '@core/constants/statuses';
import { mapSubOrderRow } from '../suborderInclude';

describe('seller share of a multi-vendor payment', () => {
  const order = { paymentStatus: PAYMENT_STATUS.PAID };

  it('reports a completed refund only for the cancelled seller', () => {
    const cancelled = mapSubOrderRow({
      order, cancelRefundStatus: REFUND_STATUS.COMPLETED, cancelRefundAmountPaise: 19970,
    } as unknown as SubOrder);
    const active = mapSubOrderRow({ order } as unknown as SubOrder);
    assert.equal(cancelled.paymentStatus, PAYMENT_STATUS.REFUNDED);
    assert.equal(cancelled.cancelRefundAmount, 199.70);
    assert.equal(active.paymentStatus, PAYMENT_STATUS.PAID);
    assert.equal(order.paymentStatus, PAYMENT_STATUS.PAID);
  });

  it('separates a fully returned seller from a paid sibling and unfinished transfers', () => {
    const refund = {
      type: 'REFUND', refundMerchandiseAmountPaise: 30000, refundAmount: '348.00',
      refundStatus: REFUND_STATUS.COMPLETED,
    };
    const status = (customerTotal: string | null, returnRequests: unknown[]) =>
      mapSubOrderRow({ order, customerTotal, returnRequests } as unknown as SubOrder).paymentStatus;
    assert.equal(status('0.00', [refund]), PAYMENT_STATUS.REFUNDED);
    assert.equal(status('0.00', [refund, { ...refund, refundStatus: REFUND_STATUS.INITIATED }]), PAYMENT_STATUS.PAID);
    assert.equal(status('0.00', [{ ...refund, type: 'EXCHANGE' }]), PAYMENT_STATUS.PAID);
    assert.equal(status('0.00', []), PAYMENT_STATUS.PAID);
    assert.equal(status('0.01', [refund]), PAYMENT_STATUS.PAID);
    assert.equal(status(null, [refund]), PAYMENT_STATUS.PAID);
    assert.equal(order.paymentStatus, PAYMENT_STATUS.PAID);
  });

  it('does not claim a pending or failed refund has settled', () => {
    for (const cancelRefundStatus of [REFUND_STATUS.PENDING, REFUND_STATUS.INITIATED, REFUND_STATUS.FAILED]) {
      const part = mapSubOrderRow({ order, cancelRefundStatus } as unknown as SubOrder);
      assert.equal(part.paymentStatus, PAYMENT_STATUS.PAID);
    }
  });
});
