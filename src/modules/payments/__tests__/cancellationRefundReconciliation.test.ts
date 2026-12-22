import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { sequelize } from '@config/db';
import { notificationsService } from '@modules/notifications/notifications.service';
import { Order } from '@database/models/order.model';
import { SubOrder } from '@database/models/subOrder.model';
import { completeCancellationRefund, reconcileCancellationRefund } from '../cancellationRefundReconciliation';

const transfer = { orderId: 'order', paymentId: 'pay', refundId: 'rfnd', amount: 1234 };
const processed = { id: 'rfnd', payment_id: 'pay', amount: 1234, status: 'processed' };

describe('missing cancellation refund webhooks', () => {
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  beforeEach(() => {
    mock.method(sequelize, 'transaction', async (run: (tx: unknown) => Promise<unknown>) => run(transaction));
  });
  afterEach(() => mock.restoreAll());

  it('never settles mismatched, pending or unavailable transfers', async () => {
    const update = mock.method(Order, 'update', async () => [1] as never);
    for (const mismatch of [{ amount: 1 }, { amount: undefined }, { payment_id: 'other' }, { id: 'old' }]) {
      await assert.rejects(reconcileCancellationRefund(transfer, async () => ({ ...processed, ...mismatch })), /match/);
    }
    await reconcileCancellationRefund(transfer, async () => ({ ...processed, status: 'pending' }));
    await assert.rejects(reconcileCancellationRefund(transfer, async () => { throw new Error('timeout'); }), /timeout/);
    assert.equal(update.mock.callCount(), 0);
  });

  it('settles a whole order only while its matching refund is initiated', async () => {
    mock.method(Order, 'findByPk', async () => null);
    const update = mock.method(Order, 'update', async (_values: object, _options: object) => [1]);
    await reconcileCancellationRefund(transfer, async () => processed);
    assert.deepEqual(update.mock.calls[0]?.arguments, [
      { paymentStatus: 'REFUNDED', cancelRefundStatus: 'COMPLETED' },
      { transaction, where: { id: 'order', cancelRefundStatus: 'INITIATED', cancelRazorpayRefundId: 'rfnd' } },
    ]);
  });

  it('leaves the parent paid when a single seller refund settles', async () => {
    mock.method(Order, 'findByPk', async () => ({ status: 'SHIPPED' }) as never);
    const parent = mock.method(Order, 'update', async () => [1] as never);
    const part = mock.method(SubOrder, 'update', async (_values: object, _options: object) => [1]);
    await reconcileCancellationRefund({ ...transfer, subOrderId: 'seller' }, async () => processed);
    assert.deepEqual(part.mock.calls[0]?.arguments[0], { cancelRefundStatus: 'COMPLETED' });
    assert.equal(parent.mock.callCount(), 0);
  });

  it('keeps part completion retryable when the processed notification cannot be recorded', async () => {
    mock.method(Order, 'findByPk', async () => ({ id: 'order', userId: 'customer', status: 'SHIPPED' }) as never);
    const update = mock.method(SubOrder, 'update', async (_values: object, _options: { transaction: unknown }) => [1]);
    const notify = mock.method(notificationsService, 'sendRefundProcessed', async () => {
      throw new Error('notification insert interrupted');
    });
    await assert.rejects(
      completeCancellationRefund(transfer.orderId, transfer.refundId, transfer.amount, 'seller'),
      /notification insert interrupted/,
    );
    assert.equal(update.mock.calls[0]?.arguments[1].transaction, transaction);
    assert.equal(notify.mock.calls[0]?.arguments[4], transaction);
  });

  it('marks a confirmed bank failure retryable for the matching RTO part', async () => {
    const part = mock.method(SubOrder, 'update', async (_values: object, _options: object) => [1]);
    mock.method(Order, 'update', async () => [0] as never);
    await reconcileCancellationRefund({ ...transfer, subOrderId: 'rto' }, async () => ({ ...processed, status: 'failed' }));
    assert.deepEqual(part.mock.calls[0]?.arguments[1], {
      where: { id: 'rto', orderId: 'order', cancelRazorpayRefundId: 'rfnd', cancelRefundStatus: 'INITIATED' },
    });
    assert.equal((part.mock.calls[0]?.arguments[0] as { cancelRefundStatus: string }).cancelRefundStatus, 'FAILED');
  });
});
