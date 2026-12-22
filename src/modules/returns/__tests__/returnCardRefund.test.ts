import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { REFUND_STATUS, RETURN_STATUS } from '@core/constants/statuses';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { OrderItem } from '@database/models/orderItem.model';
import { paymentsService } from '@modules/payments/payments.service';
import { markReturnCardRefundFailed, retryReturnCardRefund } from '../returnCardRefund';
import { serializeReturn, serializeReturnSummary } from '../returnSerializer';
import { RETURN_REFUND_MAX_ATTEMPTS } from '../refundRetryPolicy';

describe('Return card refund failures', () => {
  afterEach(() => mock.restoreAll());

  function fixture() {
    const state = {
      id: 'return-1',
      orderItemId: 'item-1',
      status: RETURN_STATUS.RECEIVED,
      refundStatus: REFUND_STATUS.INITIATED as string,
      refundAttemptCount: 0,
      razorpayRefundId: 'rfnd_first' as string | null,
      razorpayRefundAmount: '140.70',
    };
    const readRow = () => ({ ...state, get: () => ({ ...state }) }) as unknown as ReturnRequest;
    mock.method(ReturnRequest, 'findByPk', async () => readRow());
    const update = mock.method(
      ReturnRequest,
      'update',
      async (values: object, { where }: { where: Record<string, unknown> }) => {
        if (Object.entries(where).some(([key, value]) => Reflect.get(state, key) !== value)) {
          return [0];
        }
        Object.assign(state, values);
        return [1];
      },
    );
    return { state, readRow, update };
  }

  it('shows the failure to the customer and allows exactly one concurrent retry claim', async () => {
    const { state, readRow } = fixture();
    mock.method(OrderItem, 'findByPk', async () => ({
      subOrder: { order: { razorpayPaymentId: 'pay_checkout' } },
    }));
    const create = mock.method(paymentsService, 'createRazorpayRefund', async () => 'rfnd_retry');

    await markReturnCardRefundFailed('rfnd_first', state.id);
    const customerReturn = serializeReturn(readRow(), 5);
    assert.equal(customerReturn.status, RETURN_STATUS.RECEIVED);
    assert.equal(customerReturn.refundStatus, REFUND_STATUS.FAILED);
    assert.match(customerReturn.refundCustomerMessage ?? '', /issue processing your bank refund/);
    assert.equal(customerReturn.creditNoteId, null);
    assert.equal(state.refundAttemptCount, 1);

    const results = await Promise.allSettled([
      retryReturnCardRefund(state.id, 'admin-1'),
      retryReturnCardRefund(state.id, 'admin-1'),
    ]);
    assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
    assert.equal(create.mock.callCount(), 1);
    assert.deepEqual(create.mock.calls[0]?.arguments, [
      'pay_checkout', 14_070, { returnRequestId: state.id },
    ]);
    assert.equal(state.razorpayRefundId, 'rfnd_retry');
    assert.equal(state.refundStatus, REFUND_STATUS.INITIATED);
  });

  it('stops automatic retries at the limit while allowing admin recovery', async () => {
    const { state, readRow, update } = fixture();
    state.refundStatus = REFUND_STATUS.FAILED;
    state.refundAttemptCount = RETURN_REFUND_MAX_ATTEMPTS;
    for (const serialize of [serializeReturn, serializeReturnSummary]) {
      assert.match(serialize(readRow(), 5).refundCustomerMessage ?? '', /manual review/);
    }
    mock.method(OrderItem, 'findByPk', async () => ({ subOrder: { order: { razorpayPaymentId: 'pay_test' } } }));
    const create = mock.method(paymentsService, 'createRazorpayRefund', async () => 'rfnd_manual');
    assert.equal(await retryReturnCardRefund(state.id, 'system'), false);
    assert.equal(update.mock.callCount(), 0);
    assert.equal(await retryReturnCardRefund(state.id, 'admin-1'), true);
    assert.equal(create.mock.callCount(), 1);
    assert.equal(state.razorpayRefundId, 'rfnd_manual');
  });

  it('discards stale jobs before and during a claim even if the other attempt failed', async () => {
    const { state } = fixture();
    state.refundStatus = REFUND_STATUS.FAILED;
    state.refundAttemptCount = 2;
    const create = mock.method(paymentsService, 'createRazorpayRefund', async () => 'unexpected');
    const lookup = mock.method(OrderItem, 'findByPk', async () => {
      state.refundAttemptCount += 1;
      return { subOrder: { order: { razorpayPaymentId: 'pay_test' } } };
    });
    assert.equal(await retryReturnCardRefund(state.id, 'system', 1), false);
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(await retryReturnCardRefund(state.id, 'system', 2), false);
    assert.equal(state.refundAttemptCount, 3);
    assert.equal(state.refundStatus, REFUND_STATUS.FAILED);
    assert.equal(create.mock.callCount(), 0);
  });

  it('never treats a replacement exchange as a failed or retryable card refund', async () => {
    const { state, update } = fixture();
    Object.assign(state, { type: 'EXCHANGE' });
    await markReturnCardRefundFailed('rfnd_first', state.id);
    state.refundStatus = REFUND_STATUS.FAILED;
    assert.equal(await retryReturnCardRefund(state.id, 'system'), false);
    await assert.rejects(retryReturnCardRefund(state.id, 'admin-1'));
    assert.equal(update.mock.callCount(), 0);
  });

  it('ignores a failure for an older attempt or a completed refund', async () => {
    const { state, update } = fixture();
    state.razorpayRefundId = 'rfnd_retry';
    await markReturnCardRefundFailed('rfnd_first', state.id);
    state.refundStatus = REFUND_STATUS.COMPLETED;
    await markReturnCardRefundFailed('rfnd_retry', state.id);
    assert.equal(update.mock.callCount(), 0);
  });

  it('asks Razorpay to redeliver when the create call has not recorded the ID yet', async () => {
    const { state, update } = fixture();
    state.razorpayRefundId = null;
    await assert.rejects(markReturnCardRefundFailed('rfnd_first', state.id), /ID has not been recorded/);

    state.refundStatus = REFUND_STATUS.PENDING;
    state.razorpayRefundId = 'rfnd_first';
    await assert.rejects(markReturnCardRefundFailed('rfnd_first', state.id), /ID has not been recorded/);
    await assert.rejects(markReturnCardRefundFailed('rfnd_retry', state.id), /ID has not been recorded/);
    assert.equal(update.mock.callCount(), 0);
  });
});
