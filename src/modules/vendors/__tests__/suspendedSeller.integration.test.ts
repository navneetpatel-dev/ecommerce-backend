import assert from 'node:assert/strict';
import bcrypt from 'bcrypt';
import { after, before, describe, it, mock } from 'node:test';
import { User } from '@database/models/user.model';
import { otpService } from '@modules/auth/otp.service';
import { settingsService } from '@modules/settings/settings.service';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
const PASSWORD = 'Seller-Passw0rd!';

describe('a suspended seller', { skip: SKIP_ON_DEV_DB }, () => {
  let waiting: { id: string };
  let refreshToken: string;
  let orderId: string;

  const signIn = (password = PASSWORD) => world.call('POST', '/auth/login', null, { email: world.a.owner.email, password });

  before(async () => {
    world = await startCatalogWorld();
    await rows('UPDATE users SET "passwordHash" = :hash, "emailVerified" = true WHERE id = :id RETURNING id', {
      hash: await bcrypt.hash(PASSWORD, 4),
      id: world.a.owner.id,
    });
    const sold = await world.liveProduct(world.a);
    await world.call('POST', '/cart/items', world.customer, { variantId: sold.variantId, quantity: 1 });
    orderId = world.expectStatus(
      await world.call(
        'POST',
        '/checkout',
        world.customer,
        { shippingAddressId: world.addressId, billingAddressId: world.addressId, paymentMethod: 'COD' },
        { 'idempotency-key': world.requestId() },
      ),
      201,
      'order',
    ).data.orderId;
    waiting = await world.draftProduct(world.a);
    world.expectStatus(await world.call('POST', `/products/${waiting.id}/submit`, world.a.owner), 200, 'submit');
    const session = await fetch(`${world.base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: world.a.owner.email, password: PASSWORD }),
    });
    assert.equal(session.status, 200);
    refreshToken = decodeURIComponent(/refreshToken=([^;]+)/i.exec(session.headers.get('set-cookie') ?? '')![1]!);
    // A request before the suspension, so any cached standing must be dropped by it.
    world.expectStatus(await world.call('GET', '/auth/me', world.a.owner), 200, 'me');
    world.expectStatus(
      await world.call('PATCH', `/vendors/${world.a.id}/suspend`, world.admin, { reason: 'Counterfeit goods reported' }),
      200,
      'suspend',
    );
  });
  after(async () => {
    mock.restoreAll();
    await world.close();
  });

  const refusal = async (error: Json) => {
    assert.equal(error.code, 'SELLER_ACCOUNT_SUSPENDED', JSON.stringify(error));
    assert.match(error.message, /suspended/i);
    assert.ok(error.message.includes('Counterfeit goods reported'), error.message);
    assert.ok(error.message.includes((await settingsService.getPlatformSettings()).supportEmail), error.message);
  };

  it('cannot sign in, and is told why', async () => {
    const reply = await signIn();
    assert.equal(reply.status, 403, reply.text);
    await refusal(reply.error);
  });

  it('learns nothing without the right password', async () => {
    const reply = await signIn('wrong-password-1A');
    assert.equal(reply.error.code, 'INVALID_CREDENTIALS', reply.text);
    assert.ok(!reply.text.includes('Counterfeit'));
  });

  it('cannot sign in with a one-time code either', async () => {
    mock.method(otpService, 'verifyLoginCode', async () => (await User.findByPk(world.a.owner.id, { include: ['role'] }))!);
    const reply = await world.call('POST', '/auth/otp/verify', null, { email: world.a.owner.email, code: '123456' });
    assert.equal(reply.status, 403, reply.text);
    await refusal(reply.error);
  });

  it('is refused everywhere with a token or session from before', async () => {
    for (const [method, path, body] of [
      ['GET', '/auth/me', undefined],
      ['POST', '/products', { categoryId: (await world.category()).id, name: `Late ${unique()}`, description: 'x', basePrice: 10 }],
      [
        'PATCH',
        `/inventory/variants/${(await rows<{ id: string }>('SELECT id FROM product_variants WHERE "productId" = :id', { id: waiting.id }))[0]!.id}/stock`,
        { stock: 1, expectedStock: 10 },
      ],
    ] as const) {
      const reply = await world.call(method, path, world.a.owner, body);
      assert.equal(reply.status, 401, `${path}: ${reply.text}`);
      await refusal(reply.error);
    }
    const renewed = await world.call('POST', '/auth/refresh', null, { refreshToken });
    assert.equal(renewed.status, 401, renewed.text);
  });

  it('has nothing approved or submitted for them', async () => {
    const approve = await world.call('POST', `/products/${waiting.id}/approve`, world.admin, {});
    assert.equal(approve.status, 422, approve.text);
    assert.match(approve.error.message, /suspended/i);
  });

  it('leaves their open orders to the platform, which the order view points out', async () => {
    const view = async (who = world.admin) => world.expectStatus(await world.call('GET', `/orders/${orderId}`, who), 200, 'order').data;
    const [part] = (await view()).subOrders as Json[];
    assert.equal(part.sellerSuspended, true);
    assert.equal((await view(world.customer)).subOrders[0].sellerSuspended, undefined, "not the buyer's business");
    world.expectStatus(
      await world.call('PATCH', `/suborders/${part.id}/status`, world.admin, { status: 'SHIPPED', trackingId: `PLATFORM-${unique()}` }),
      200,
      'ship',
    );
    assert.equal((await view()).subOrders[0].status, 'SHIPPED');
  });

  it('leaves other sellers alone', async () => {
    world.expectStatus(await world.call('GET', '/auth/me', world.b.owner), 200, 'other');
  });

  it('only an approved vendor can be suspended', async () => {
    const pending = await world.createVendor();
    await rows("UPDATE vendors SET status = 'PENDING' WHERE id = :id RETURNING id", { id: pending.id });
    const reply = await world.call('PATCH', `/vendors/${pending.id}/suspend`, world.admin, { reason: 'Not yet reviewed' });
    assert.equal(reply.status, 422, reply.text);
    assert.equal((await rows<{ status: string }>('SELECT status FROM vendors WHERE id = :id', { id: pending.id }))[0]!.status, 'PENDING');
  });

  it('signs in again once unsuspended', async () => {
    world.expectStatus(await world.call('PATCH', `/vendors/${world.a.id}/unsuspend`, world.admin), 200, 'unsuspend');
    assert.equal((await signIn()).status, 200);
    world.expectStatus(await world.call('GET', '/auth/me', world.a.owner), 200, 'me');
    await world.approve(waiting.id);
  });
});
