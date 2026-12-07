import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
const WHY = 'Customer asked support to place this order by phone';

async function waitFor<T>(sql: string, replacements: Record<string, unknown>): Promise<T[]> {
  let found: T[] = [];
  for (let i = 0; i < 30 && found.length === 0; i += 1) {
    found = await rows<T>(sql, replacements);
    if (found.length === 0) await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return found;
}

describe('assisted checkout, end to end', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  it('adds to the customer\'s cart, places the order by Cash on Delivery, tells the customer, and can cancel it', async () => {
    const customer = world.customer;
    const product = await world.liveProduct(world.a, { price: 500, stock: 5 });
    await rows(`DELETE FROM cart_items WHERE "cartId" IN (SELECT id FROM carts WHERE "userId" = :id) RETURNING id`, { id: customer.id });

    assert.equal((await world.call('POST', `/users/${customer.id}/cart/items`, world.admin, { variantId: product.variantId, quantity: 2 })).status, 422, 'a reason is needed');
    const added = world.expectStatus(await world.call('POST', `/users/${customer.id}/cart/items`, world.admin, { variantId: product.variantId, quantity: 2, reason: WHY }), 200, 'add item');
    assert.equal(added.data.items.length, 1);
    assert.equal(added.data.items[0].quantity, 2);
    const shown = world.expectStatus(await world.call('GET', `/users/${customer.id}/cart`, world.admin), 200, 'cart');
    assert.equal(shown.data.items[0].product.name, product.name);
    assert.equal((await world.call('GET', `/users/${customer.id}/cart`, world.customer)).status, 403);

    const base = { shippingAddressId: world.addressId, payWith: 'COD' };
    const quote = world.expectStatus(await world.call('POST', `/users/${customer.id}/assisted-quote`, world.admin, base), 200, 'quote');
    assert.ok(quote.data.grandTotal > 0);

    const placed = world.expectStatus(await world.call('POST', `/users/${customer.id}/assisted-orders`, world.admin, { ...base, reason: WHY }), 201, 'place');
    const [order] = await rows<{ id: string; status: string; paymentMethod: string }>(`SELECT id, status, "paymentMethod" FROM orders WHERE "userId" = :id ORDER BY "createdAt" DESC LIMIT 1`, { id: customer.id });
    assert.ok(order, JSON.stringify(placed.data).slice(0, 200));
    assert.equal(order!.paymentMethod, 'COD');
    assert.equal((await world.call('GET', `/users/${customer.id}/cart`, world.admin)).data.items.length, 0, 'the cart is emptied by the order');

    const audit = await rows(`SELECT 1 FROM audit_logs WHERE "entityId" = :id AND action = 'ORDER_PLACED_BY_ADMIN'`, { id: customer.id });
    assert.ok(audit.length >= 1, 'the order is on the activity log');

    const mail = await waitFor<{ payload: unknown }>(`SELECT payload FROM notification_logs WHERE "userId" = :id AND type = 'ORDER_CONFIRMATION' AND "referenceId" = :order`, { id: customer.id, order: order!.id });
    assert.ok(JSON.stringify(mail[0]?.payload ?? '').includes('placed for you by our support team'), 'the confirmation says support placed it');

    assert.equal((await world.call('POST', `/users/${customer.id}/orders/${order!.id}/cancel`, world.admin, { reason: 'short' })).status, 422);
    assert.equal((await world.call('POST', `/users/${customer.id}/orders/${order!.id}/cancel`, world.customer, { reason: WHY })).status, 403);
    world.expectStatus(await world.call('POST', `/users/${customer.id}/orders/${order!.id}/cancel`, world.admin, { reason: WHY }), 200, 'cancel');
    assert.equal((await rows<{ status: string }>(`SELECT status FROM orders WHERE id = :id`, { id: order!.id }))[0]!.status, 'CANCELLED');
    assert.equal((await world.call('POST', `/users/${customer.id}/orders/${order!.id}/cancel`, world.admin, { reason: WHY })).status, 422, 'cancelling twice is refused');
  });

  it('pays from the wallet in full, and refuses when the wallet cannot cover it', async () => {
    const customer = await world.createActor('CUSTOMER');
    const [address] = await rows<{ id: string }>(
      `INSERT INTO addresses (id, "userId", line1, city, state, country, pincode, "isDefault", "createdAt", "updatedAt")
       VALUES (gen_random_uuid(), :id, '9 Test Road', 'Bengaluru', 'Karnataka', 'India', '560001', true, now(), now()) RETURNING id`,
      { id: customer.id },
    );
    const product = await world.liveProduct(world.a, { price: 300, stock: 5 });
    world.expectStatus(await world.call('POST', `/users/${customer.id}/cart/items`, world.admin, { variantId: product.variantId, quantity: 1, reason: WHY }), 200, 'add item');
    const order = { shippingAddressId: address!.id, payWith: 'WALLET', reason: WHY };
    const poor = await world.call('POST', `/users/${customer.id}/assisted-orders`, world.admin, order);
    assert.ok(poor.status >= 400 && poor.status < 500, `an empty wallet cannot pay: ${poor.status}`);
    world.expectStatus(await world.call('POST', `/users/${customer.id}/wallet-adjust`, world.admin, { kind: 'WALLET', direction: 'CREDIT', amount: 1000, reasonCode: 'GOODWILL', note: WHY }), 200, 'credit');
    world.expectStatus(await world.call('POST', `/users/${customer.id}/assisted-orders`, world.admin, order), 201, 'place from wallet');
    const wallet = world.expectStatus(await world.call('GET', `/users/${customer.id}/wallet`, world.admin), 200, 'wallet');
    assert.ok(wallet.data.balance < 1000, 'the wallet paid for it');
  });
});
