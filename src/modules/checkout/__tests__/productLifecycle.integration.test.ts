import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, describe, it, mock } from 'node:test';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { s3Client } from '@config/s3';
import { mediaStorage } from '@modules/products/productMediaRules';
import { env } from '@config/env';
import { Address } from '@database/models/address.model';
import { settingsService } from '@modules/settings/settings.service';
import { paymentsService } from '@modules/payments/payments.service';
import { toPaise } from '@modules/pricing/money';
import { orderedProductImageUrls } from '@modules/products/soldImages';
import { rows, SKIP_ON_DEV_DB, startCatalogWorld, unique, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

describe('product purchase lifecycle across vendor, superadmin, and customer', { skip: SKIP_ON_DEV_DB }, () => {
  let world: CatalogWorld;
  before(async () => {
    if (s3Client) mock.method(mediaStorage, 'configured', () => false);
    world = await startCatalogWorld();
  });
  after(async () => { mock.restoreAll(); await world?.close(); });

  const checked = async (
    status: number, method: string, path: string, actor = world.customer, body?: unknown, headers?: Record<string, string>,
  ) => world.expectStatus(await world.call(method, path, actor, body, headers), status, `${method} ${path}`).data;
  const add = (variantId: string) => checked(201, 'POST', '/cart/items', world.customer, { variantId, quantity: 1 });
  const checkoutBody = (paymentMethod = 'COD') => ({ shippingAddressId: world.addressId, paymentMethod });
  const quote = (paymentMethod?: string) => checked(200, 'POST', '/checkout/quote', world.customer, checkoutBody(paymentMethod));
  const order = (id: string) => checked(200, 'GET', `/orders/${id}`);
  const headers = () => ({ 'idempotency-key': world.requestId() });

  it('requires the reviewed cart even when the replacement costs exactly the same', async () => {
    const first = await world.liveProduct(world.a);
    const second = await world.liveProduct(world.a, { categoryId: first.categoryId });
    await add(first.variantId);
    const original = await quote();
    const cart = await checked(200, 'GET', '/cart');
    await checked(200, 'DELETE', `/cart/items/${cart.items[0].id}`);
    await add(second.variantId);
    const current = await quote();
    assert.equal(current.grandTotal, original.grandTotal);
    assert.notEqual(current.quoteRevision, original.quoteRevision);
    const stale = await world.call('POST', '/checkout', world.customer, {
      ...checkoutBody(), expectedGrandTotal: original.grandTotal, quoteRevision: original.quoteRevision,
    }, headers());
    assert.equal(stale.status, 409, stale.text);
    assert.equal(stale.error.code, 'CHECKOUT_QUOTE_CHANGED');
    const noQuote = await fetch(`${world.base}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${world.customer.token}` },
      body: JSON.stringify(checkoutBody()),
    });
    assert.equal(noQuote.status, 409);
    const input = { ...checkoutBody(), quoteRevision: current.quoteRevision };
    const key = headers();
    const [firstAttempt, secondAttempt] = await Promise.all([
      checked(201, 'POST', '/checkout', world.customer, input, key),
      checked(201, 'POST', '/checkout', world.customer, input, key),
    ]);
    assert.equal(firstAttempt.orderId, secondAttempt.orderId);
    assert.equal((await order(firstAttempt.orderId)).subOrders[0].items[0].variantId, second.variantId);
    const [stock] = await rows<{ stock: number }>('SELECT stock FROM product_variants WHERE id = :id', { id: second.variantId });
    assert.equal(stock?.stock, 9);
  });

  it('serializes a listing pause with a checkout that has locked that listing', async (t) => {
    const product = await world.liveProduct(world.a);
    await add(product.variantId);
    const current = await quote();
    const reached = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const realFind = Address.findOne.bind(Address);
    let gated = false;
    t.mock.method(Address, 'findOne', async (options: Parameters<typeof realFind>[0]) => {
      if (options?.transaction && !gated) {
        gated = true;
        reached.resolve();
        await proceed.promise;
      }
      return realFind(options);
    });
    const placing = world.call('POST', '/checkout', world.customer, {
      ...checkoutBody(), quoteRevision: current.quoteRevision,
    }, headers());
    let pausing: ReturnType<CatalogWorld['call']> | undefined;
    try {
      await Promise.race([reached.promise, placing.then((result) => assert.fail(result.text))]);
      pausing = world.call('POST', `/products/${product.id}/pause`, world.a.owner);
      const waits = async () => {
        for (let attempt = 0; attempt < 50; attempt += 1) {
          const [wait] = await rows<{ waiting: boolean }>(
            `SELECT EXISTS(SELECT 1 FROM pg_stat_activity
               WHERE datname = current_database() AND wait_event_type = 'Lock'
               AND query LIKE '%FOR UPDATE%' AND query LIKE :product) AS waiting`,
            { product: `%${product.id}%` },
          );
          if (wait?.waiting) return true;
          await delay(20);
        }
        return false;
      };
      assert.equal(await Promise.race([waits(), pausing.then(() => false)]), true, 'pause waits for the in-flight sale');
    } finally {
      proceed.resolve();
      await Promise.all([placing, pausing]);
    }
    world.expectStatus(await placing, 201, 'checkout completes first');
    world.expectStatus(await pausing!, 200, 'pause commits after checkout');
    await checked(404, 'GET', `/products/${product.id}`);
    await checked(404, 'POST', '/cart/items', world.customer, { variantId: product.variantId, quantity: 1 });
  });

  it('replays a draft, option, and image and preserves the purchased details through delivery and refund', async (t) => {
    const settings = settingsService.getPlatformSettings.bind(settingsService);
    t.mock.method(settingsService, 'getPlatformSettings', async () => ({ ...await settings(), autoApproveProducts: false }));
    const category = await world.category({ returnWindowDays: 30 });
    let originalImage = 'https://example.invalid/original-purchase.jpg';
    let revisedImage = 'https://example.invalid/revised-listing.jpg';
    const dto = { name: `Audited lamp ${unique()}`, description: 'A blue lamp', categoryId: category.id, basePrice: 700 };
    const createKey = headers();
    const draft = await checked(201, 'POST', '/products', world.a.owner, dto, createKey);
    assert.equal((await checked(201, 'POST', '/products', world.a.owner, dto, createKey)).id, draft.id);
    const conflicting = await world.call('POST', '/products', world.a.owner, { ...dto, name: `Different ${unique()}` }, createKey);
    assert.equal(conflicting.status, 409, conflicting.text);
    assert.equal(conflicting.error.code, 'CREATION_PAYLOAD_CONFLICT');

    const variants = `/products/${draft.id}/variants`;
    const variantBody = { sku: `LAMP-${unique()}`, price: 700, stock: 2, attributes: { Color: 'Blue' } };
    const variantKey = headers();
    const variant = await checked(201, 'POST', variants, world.a.owner, variantBody, variantKey);
    assert.equal((await checked(201, 'POST', variants, world.a.owner, variantBody, variantKey)).id, variant.id);

    const images = `/products/${draft.id}/images`;
    if (s3Client) {
      t.mock.method(mediaStorage, 'configured', () => true);
      const put = t.mock.method(s3Client, 'send', async (command: unknown) => {
        assert.ok(command instanceof PutObjectCommand);
        assert.equal(command.input.ContentType, 'image/png');
        assert.ok(Buffer.isBuffer(command.input.Body));
        return { ETag: 'product-lifecycle' };
      });
      const upload = (filename: string) => checked(201, 'POST', '/uploads', world.a.owner, {
        entityType: 'products', entityId: draft.id, purpose: 'images',
        file: { filename, dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=' },
      });
      originalImage = (await upload('original.png')).url;
      revisedImage = (await upload('replacement.png')).url;
      assert.equal(put.mock.callCount(), 2);
    }
    const imageBody = { url: originalImage, variantId: variant.id, isPrimary: true };
    const imageKey = headers();
    const image = await checked(201, 'POST', images, world.a.owner, imageBody, imageKey);
    assert.equal((await checked(201, 'POST', images, world.a.owner, imageBody, imageKey)).id, image.id);
    const listing = `/products/${draft.id}`;
    assert.equal((await checked(200, 'GET', listing, world.a.owner)).images.length, 1);
    await checked(404, 'GET', listing);
    assert.equal((await checked(200, 'POST', `${listing}/submit`, world.a.owner)).status, 'PENDING_APPROVAL');
    const rejectionNote = 'Please document the shade in the description.';
    await checked(200, 'POST', `${listing}/reject`, world.admin, { rejectionNote });
    assert.equal((await checked(200, 'GET', listing, world.a.owner)).rejectionNote, rejectionNote);
    await checked(404, 'GET', listing);
    await checked(200, 'PATCH', listing, world.a.owner, { description: 'A lamp with a blue enamel shade.' });
    await checked(200, 'POST', `${listing}/submit`, world.a.owner);
    await checked(200, 'POST', `${listing}/approve`, world.admin);
    assert.equal((await checked(200, 'GET', listing)).status, 'LIVE');

    await add(variant.id);
    const current = await quote();
    const request = { ...checkoutBody(), quoteRevision: current.quoteRevision };
    const placeKey = headers();
    const placed = await checked(201, 'POST', '/checkout', world.customer, request, placeKey);
    const replay = await checked(201, 'POST', '/checkout', world.customer, request, placeKey);
    assert.equal(replay.orderId, placed.orderId);
    const recovery = `/checkout/operations/${placeKey['idempotency-key']}/recover`;
    assert.equal((await checked(200, 'POST', recovery)).orderId, placed.orderId);
    // Checkout is a shopper route: a store owner is refused outright, so it can never read another person's order.
    await checked(403, 'POST', recovery, world.b.owner);

    await checked(200, 'PATCH', `/products/variants/${variant.id}`, world.a.owner, { attributes: { Color: 'Red' } });
    await checked(200, 'PATCH', `/products/images/${image.id}`, world.a.owner, { url: revisedImage });
    const part = (await order(placed.orderId)).subOrders[0];
    assert.deepEqual(part.items[0].variantAttributes, { Color: 'Blue' });
    assert.equal(part.items[0].imageUrl, originalImage);
    assert.ok((await orderedProductImageUrls()).includes(originalImage), 'orphan cleanup must retain the sold image');

    const shipped = await checked(200, 'PATCH', `/suborders/${part.id}/status`, world.a.owner, { status: 'SHIPPED', trackingId: unique() });
    assert.deepEqual(shipped.items[0].variantAttributes, { Color: 'Blue' });
    const { shipment } = (await order(placed.orderId)).subOrders[0];
    await checked(200, 'PATCH', `/shipping/admin/shipments/${shipment.id}/status`, world.admin, { status: 'DELIVERED', codCollected: true });
    assert.equal((await order(placed.orderId)).paymentStatus, 'PAID');

    const requested = await checked(201, 'POST', '/returns', world.customer, {
      orderItemId: part.items[0].id, type: 'REFUND', reasonCode: 'DAMAGED', reason: 'The lamp arrived damaged', returnQuantity: 1,
    });
    const move = (status: string) => checked(200, 'PATCH', `/returns/${requested.id}/transition`, world.admin, { status });
    await move('APPROVED');
    await move('PICKUP_SCHEDULED');
    const refunded = await move('RECEIVED');
    assert.equal(refunded.refundStatus, 'COMPLETED');
    assert.ok(refunded.walletRefundAmount > 0);
    assert.equal((await checked(200, 'GET', `/returns/${requested.id}`)).refundAmount, refunded.walletRefundAmount);
    await checked(200, 'GET', `/returns/${requested.id}/credit-note`);
  });

  it('replays the same online payment session and processes capture and card refund webhooks', async (t) => {
    const secret = env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret || !env.RAZORPAY_KEY_ID) return t.skip('requires local Razorpay test configuration');
    const gatewayId = `order_${unique()}`;
    const paymentId = `pay_${unique()}`;
    const refundId = `rfnd_${unique()}`;
    const createGateway = t.mock.method(paymentsService, 'createRazorpayOrderForOrder', async (placed, amount, transaction) => {
      await placed.update({ razorpayOrderId: gatewayId }, { transaction });
      return { razorpayOrderId: gatewayId, amount: toPaise(amount!), currency: 'INR', keyId: env.RAZORPAY_KEY_ID! };
    });
    const refundGateway = t.mock.method(paymentsService, 'createRazorpayRefund', async () => refundId);
    const signedEvent = (event: string, payload: Record<string, unknown>) => {
      const body = { id: `evt_${unique()}`, event, payload };
      return checked(200, 'POST', '/webhooks/razorpay', world.customer, body, {
        'x-razorpay-signature': createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex'),
      });
    };
    const category = await world.category({ returnWindowDays: 30 });
    const product = await world.liveProduct(world.a, { categoryId: category.id, price: 700 });
    await add(product.variantId);
    const current = await quote('RAZORPAY');
    const request = { ...checkoutBody('RAZORPAY'), quoteRevision: current.quoteRevision };
    const key = headers();
    const [placed, replay] = await Promise.all([
      checked(201, 'POST', '/checkout', world.customer, request, key),
      checked(201, 'POST', '/checkout', world.customer, request, key),
    ]);
    assert.equal(placed.razorpayOrderId, gatewayId);
    assert.deepEqual(replay, placed);
    assert.equal(createGateway.mock.callCount(), 1);
    await signedEvent('payment.captured', { payment: { entity: { id: paymentId, order_id: gatewayId, amount: placed.amount } } });
    const paid = await order(placed.orderId);
    assert.equal(paid.paymentStatus, 'PAID');
    const part = paid.subOrders[0];
    await checked(200, 'PATCH', `/suborders/${part.id}/status`, world.a.owner, { status: 'SHIPPED', trackingId: unique() });
    const { shipment } = (await order(placed.orderId)).subOrders[0];
    await checked(200, 'PATCH', `/shipping/admin/shipments/${shipment.id}/status`, world.admin, { status: 'DELIVERED' });
    const requested = await checked(201, 'POST', '/returns', world.customer, {
      orderItemId: part.items[0].id, type: 'REFUND', reasonCode: 'DAMAGED', reason: 'Broken in shipment',
    });
    const move = (status: string) => checked(200, 'PATCH', `/returns/${requested.id}/transition`, world.admin, { status });
    await move('APPROVED');
    await move('PICKUP_SCHEDULED');
    const received = await move('RECEIVED');
    assert.equal(received.refundStatus, 'INITIATED');
    assert.equal(refundGateway.mock.callCount(), 1);
    const refundAmount = toPaise(received.razorpayRefundAmount);
    assert.ok(refundAmount > 0);
    const refund = { id: refundId, payment_id: paymentId, amount: refundAmount, notes: { returnRequestId: requested.id } };
    await signedEvent('refund.processed', { refund: { entity: refund } });
    await signedEvent('refund.processed', { refund: { entity: refund } });
    const settled = await checked(200, 'GET', `/returns/${requested.id}`);
    assert.equal(settled.refundStatus, 'COMPLETED');
    assert.equal(refundGateway.mock.callCount(), 1);
    await checked(200, 'GET', `/returns/${requested.id}/credit-note`);
  });
});
