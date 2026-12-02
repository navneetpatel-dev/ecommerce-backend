import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { User } from '@database/models/user.model';
import { resolveRazorpayCustomerId } from '../razorpayCustomer';

type CustomerApi = NonNullable<Parameters<typeof resolveRazorpayCustomerId>[1]>;

const userId = 'shopper';
const staleId = 'cust_stale';
const replacementId = 'cust_replacement';
const missing = {
  statusCode: 400,
  error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' },
};

function fixture(storedId: string | null, lookupError: unknown = null, updatedRows = 1) {
  mock.method(User, 'findByPk', async () => ({
    id: userId,
    name: 'Test Shopper',
    email: 'shopper@example.com',
    phone: null,
    razorpayCustomerId: storedId,
  }) as User);
  const update = mock.method(User, 'update', async () => [updatedRows] as never);
  const fetch = mock.fn(async () => {
    if (lookupError) throw lookupError;
    return { id: storedId };
  });
  const create = mock.fn(async (_data: unknown) => ({ id: replacementId }));
  const customers = { fetch, create } as unknown as CustomerApi;
  return { customers, fetch, create, update };
}

describe('Razorpay customer context for checkout', () => {
  afterEach(() => mock.restoreAll());

  it('reuses a customer found in the configured account', async () => {
    const { customers, fetch, create, update } = fixture(staleId);
    assert.equal(await resolveRazorpayCustomerId(userId, customers), staleId);
    assert.deepEqual(fetch.mock.calls[0]?.arguments, [staleId]);
    assert.equal(create.mock.callCount(), 0);
    assert.equal(update.mock.callCount(), 0);
  });

  it('replaces a missing customer and only updates the ID it previously read', async () => {
    const { customers, create, update } = fixture(staleId, missing);
    assert.equal(await resolveRazorpayCustomerId(userId, customers), replacementId);
    assert.deepEqual(create.mock.calls[0]?.arguments, [
      { name: 'Test Shopper', email: 'shopper@example.com', fail_existing: '0' },
    ]);
    assert.deepEqual(update.mock.calls[0]?.arguments, [
      { razorpayCustomerId: replacementId },
      { where: { id: userId, razorpayCustomerId: staleId } },
    ]);
  });

  it('creates a customer for a first checkout without attempting a lookup', async () => {
    const { customers, fetch, update } = fixture(null);
    assert.equal(await resolveRazorpayCustomerId(userId, customers), replacementId);
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(update.mock.calls[0]?.arguments[1], {
      where: { id: userId, razorpayCustomerId: null },
    });
  });

  it('continues without customer context on unrelated lookup failures', async () => {
    const { customers, create, update } = fixture(staleId, {
      statusCode: 400,
      error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' },
    });
    assert.equal(await resolveRazorpayCustomerId(userId, customers), null);
    assert.equal(create.mock.callCount(), 0);
    assert.equal(update.mock.callCount(), 0);
  });

  it('continues without the stale ID if creating a replacement fails', async () => {
    const { customers, update } = fixture(staleId, missing);
    mock.method(customers, 'create', async () => { throw new Error('Provider unavailable'); });
    assert.equal(await resolveRazorpayCustomerId(userId, customers), null);
    assert.equal(update.mock.callCount(), 0);
  });

  it('continues without customer context if another checkout updated the cache first', async () => {
    const { customers, update } = fixture(staleId, missing, 0);
    assert.equal(await resolveRazorpayCustomerId(userId, customers), null);
    assert.equal(update.mock.callCount(), 1);
  });
});
