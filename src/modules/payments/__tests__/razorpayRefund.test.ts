import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { createIdempotentRazorpayRefund, withRefundDeadline } from '../razorpayRefund';

describe('createIdempotentRazorpayRefund', () => {
  afterEach(() => mock.restoreAll());

  function stubRefunds(items: Array<Record<string, unknown>>) {
    const create = mock.fn(async () => ({ id: 'rfnd_new' }));
    const provider = {
      payments: { fetchMultipleRefund: async () => ({ items, count: items.length }), refund: create },
    } as unknown as NonNullable<Parameters<typeof createIdempotentRazorpayRefund>[3]>;
    return { create, provider };
  }

  it('adopts a refund already made for the same purpose instead of refunding twice', async () => {
    const { create, provider } = stubRefunds([{ id: 'rfnd_done', amount: 5000, status: 'processed', notes: { returnRequestId: 'ret-1' } }]);
    const id = await createIdempotentRazorpayRefund('pay_1', 5000, { returnRequestId: 'ret-1' }, provider);
    assert.equal(id, 'rfnd_done');
    assert.equal(create.mock.callCount(), 0);
  });

  it('creates a refund when only a failed, different-purpose or different-amount one exists', async () => {
    const { create, provider } = stubRefunds([
      { id: 'rfnd_failed', amount: 5000, status: 'failed', notes: { returnRequestId: 'ret-1' } },
      { id: 'rfnd_other', amount: 5000, status: 'processed', notes: { returnRequestId: 'ret-2' } },
      { id: 'rfnd_less', amount: 4000, status: 'processed', notes: { returnRequestId: 'ret-1' } },
    ]);
    const id = await createIdempotentRazorpayRefund('pay_1', 5000, { returnRequestId: 'ret-1' }, provider);
    assert.equal(id, 'rfnd_new');
    assert.equal(create.mock.callCount(), 1);
  });

  it('bounds a stalled SDK request', async () => {
    await assert.rejects(withRefundDeadline(new Promise<never>(() => {}), 5), /timed out/);
  });

  it('recovers the matching transfer after a lost response with no second POST', async () => {
    const notes = { reason: 'SUBORDER_CANCEL', orderId: 'order', subOrderId: 'part' };
    const rows: Record<string, unknown>[] = [];
    const { provider } = stubRefunds(rows);
    const submit = mock.method(provider.payments, 'refund', async () => {
      rows.push({ id: 'rfnd_seen', amount: 5000, notes, status: 'pending' });
      throw new Error('response lost');
    });
    assert.equal(await createIdempotentRazorpayRefund('pay_1', 5000, notes, provider), 'rfnd_seen');
    assert.equal(submit.mock.callCount(), 1);
  });

  it('stops before submission if the lookup times out', async () => {
    const { provider, create } = stubRefunds([]);
    mock.method(provider.payments, 'fetchMultipleRefund', async () => { throw new Error('timeout'); });
    await assert.rejects(createIdempotentRazorpayRefund('pay_1', 5000, {}, provider), /timeout/);
    assert.equal(create.mock.callCount(), 0);
  });

  it('finds a previous refund beyond the first page', async () => {
    const { provider, create } = stubRefunds([]);
    const notes = { reason: 'ORDER_CANCEL', orderId: 'order' };
    const first = Array.from({ length: 100 }, (_, i) => ({ id: String(i), amount: 100 }));
    mock.method(provider.payments, 'fetchMultipleRefund', async (_id: string, options: { skip: number }) => ({
      items: options.skip ? [{ id: 'previous', notes, amount: 5000, status: 'processed' }] : first,
    }));
    assert.equal(await createIdempotentRazorpayRefund('pay_1', 5000, notes, provider), 'previous');
    assert.equal(create.mock.callCount(), 0);
  });
});
