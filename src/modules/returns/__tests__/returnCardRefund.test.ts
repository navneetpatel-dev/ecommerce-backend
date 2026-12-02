import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { REFUND_STATUS, RETURN_STATUS } from '@core/constants/statuses';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { OrderItem } from '@database/models/orderItem.model';
import { paymentsService } from '@modules/payments/payments.service';
import { markReturnCardRefundFailed, retryReturnCardRefund } from '../returnCardRefund';
import { serializeReturn } from '../returnSerializer';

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
    await markReturnCardRefundFailed('rfnd_first', state.id);
    await assert.rejects(markReturnCardRefundFailed('rfnd_retry', state.id), /ID has not been recorded/);
    assert.equal(update.mock.callCount(), 0);
  });
});
