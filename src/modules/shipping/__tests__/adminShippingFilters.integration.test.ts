import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { AuditLog, Shipment } from '@database/models';
import {
  SKIP_ON_DEV_DB, startCatalogWorld, unique, type CatalogWorld, type Json,
} from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

describe('Admin shipping filters', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => { world = await startCatalogWorld(); });
  after(async () => { await world?.close(); });

  it('filters zone coverage before paginating and treats search text literally', async () => {
    const search = 'Zone coverage ' + unique();
    const create = async (suffix: string, pincodePrefixes: string[]) => world.expectStatus(
      await world.call('POST', '/shipping/zones', world.admin, {
        name: search + suffix, states: ['Delhi'], pincodePrefixes,
      }), 201, 'create zone',
    ).data;
    const stateOnly = await create('_A', []);
    const both = await create('_B', ['110']);
    const list = (filters: Record<string, string>) => world.call(
      'GET', '/shipping/zones?' + new URLSearchParams({ limit: '1', search, ...filters }), world.admin,
    );
    try {
      const first = world.expectStatus(await list({}), 200, 'first zone page');
      const second = world.expectStatus(await list({ page: '2' }), 200, 'second zone page');
      assert.equal(first.data[0]?.id, stateOnly.id);
      assert.equal(second.data[0]?.id, both.id);
      assert.equal(JSON.parse(first.text).meta.pagination.total, 2);
      const matched = world.expectStatus(await list({
        search: search + '_', state: 'delhi', pin: '110021', coverage: 'BOTH',
      }), 200, 'combined coverage filters');
      assert.deepEqual(matched.data.map((zone: Json) => zone.id), [both.id]);
      const empty = world.expectStatus(await list({ pin: '560001' }), 200, 'nonmatching pin');
      assert.deepEqual(empty.data, []);
      const updated = world.expectStatus(await world.call('PATCH', '/shipping/zones/' + both.id, world.admin, {
        pincodePrefixes: ['561'],
      }), 200, 'edit zone');
      assert.equal(updated.data.updatedBy, world.admin.id);
      assert.deepEqual((await list({ pin: '561002' })).data.map((zone: Json) => zone.id), [both.id]);
    } finally {
      await Promise.all([stateOnly, both].map((zone) => world.call('DELETE', '/shipping/zones/' + zone.id, world.admin)));
    }
  });

  it('combines shipment filters before pagination and keeps the queues protected', async () => {
    const runId = unique();
    for (const seller of [world.a, world.b]) {
      const product = await world.liveProduct(seller, { price: 700, stock: 3 });
      world.expectStatus(await world.call('POST', '/cart/items', world.customer, {
        variantId: product.variantId, quantity: 1,
      }), 201, 'add item');
    }
    const checkout = world.expectStatus(await world.call('POST', '/checkout', world.customer, {
      shippingAddressId: world.addressId, billingAddressId: world.addressId, paymentMethod: 'COD',
    }, { 'idempotency-key': world.requestId() }), 201, 'checkout').data;
    const order = world.expectStatus(await world.call('GET', '/orders/' + checkout.orderId, world.admin), 200, 'order').data;
    const parts = [world.a, world.b].map((seller) =>
      order.subOrders.find((part: Json) => part.vendorId === seller.id),
    );
    for (const [index, seller] of [world.a, world.b].entries()) {
      world.expectStatus(await world.call('PATCH', '/suborders/' + parts[index].id + '/status', seller.owner, {
        status: 'SHIPPED', trackingId: runId + index,
      }), 200, 'dispatch');
    }
    const shipments = await Promise.all(parts.map((part) => Shipment.findOne({ where: { subOrderId: part.id } })));
    const [redelivery, rto] = shipments;
    assert.ok(redelivery);
    assert.ok(rto);
    await redelivery.update({
      carrier: 'SmokeCarrier', status: 'FAILED', failedAttemptCount: 2,
      preferredRedeliverySlot: '2026-11-27, evening (4pm–8pm)',
    });
    await rto.update({
      carrier: 'SmokeCarrier', status: 'RTO_INITIATED', failedAttemptCount: 3,
      lastFailedAttemptAt: new Date('2026-11-26T19:00:00Z'),
    });
    const prefix = '/shipping/admin/';
    const list = (queue: string, query: Record<string, string>) => world.call(
      'GET', prefix + queue + '?' + new URLSearchParams({ limit: '1', ...query }), world.admin,
    );
    const day = { from: '2026-11-27', to: '2026-11-27' };
    const redeliveryQuery = {
      ...day, search: order.id, carrier: 'smokecarrier', window: 'EVENING',
      status: 'FAILED', minAttempts: '2', vendorId: world.a.id,
    };
    const pending = world.expectStatus(await list('redeliveries', redeliveryQuery), 200, 'redelivery list');
    assert.deepEqual(pending.data.map((shipment: Json) => shipment.id), [redelivery.id]);
    assert.equal(JSON.parse(pending.text).meta.pagination.total, 1);
    const empty = world.expectStatus(await list('redeliveries', { ...redeliveryQuery, page: '2' }), 200, 'second page');
    assert.deepEqual(empty.data, []);
    const rtoQuery = {
      ...day, search: order.id, carrier: 'smokecarrier', status: 'RTO_INITIATED',
      minAttempts: '3', vendorId: world.b.id, cod: 'COD',
    };
    const returning = world.expectStatus(await list('rto-shipments', rtoQuery), 200, 'RTO list');
    assert.deepEqual(returning.data.map((shipment: Json) => shipment.id), [rto.id]);
    assert.equal(JSON.parse(returning.text).meta.pagination.total, 1);
    assert.ok(returning.data[0].subOrder.items.length);
    const summary = world.expectStatus(await list('rto-shipments', { ...rtoQuery, summary: '1', sort: 'attempts' }), 200, 'RTO summary');
    assert.equal(summary.data[0]?.id, rto.id);
    assert.equal(summary.data[0]?.subOrder?.items, undefined);
    const detailPath = prefix + 'rto-shipments/' + rto.id;
    const detail = world.expectStatus(await world.call('GET', detailPath, world.admin), 200, 'RTO detail');
    assert.ok(detail.data.subOrder.items.length);
    assert.equal((await world.call('GET', detailPath, world.a.owner)).status, 403);

    const confirmed = await world.call('POST', prefix + 'redeliveries/' + redelivery.id + '/confirm', world.admin, {
      slot: '2026-11-27, evening (4pm–8pm)',
    });
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.deepEqual((await list('redeliveries', redeliveryQuery)).data, []);
    assert.equal(await AuditLog.count({
      where: { action: 'SHIPMENT_REDELIVERY_CONFIRMED', actorId: world.admin.id, entityId: redelivery.id },
    }), 1);
    assert.deepEqual((await list('rto-shipments', { ...rtoQuery, cod: 'PREPAID' })).data, []);
    assert.equal((await list('redeliveries', { from: '2026-11-28', to: '2026-11-27' })).status, 422);
    for (const path of ['redeliveries', 'rto-shipments']) {
      assert.equal((await world.call('GET', prefix + path, world.a.owner)).status, 403);
    }
    const receipt = world.expectStatus(await world.call('PATCH',
      prefix + 'shipments/' + rto.id + '/status', world.admin, { status: 'RTO_DELIVERED' }),
    200, 'receive RTO');
    assert.equal(receipt.data.status, 'RTO_DELIVERED');
    assert.deepEqual((await list('rto-shipments', rtoQuery)).data, []);
    assert.equal(await AuditLog.count({
      where: { action: 'SHIPMENT_STATUS_UPDATED', actorId: world.admin.id, entityId: rto.id },
    }), 1);
  });

  it('paginates named rates with database filters and keeps the legacy list contract', async () => {
    const name = 'Rates fixture ' + unique();
    const zone = world.expectStatus(await world.call('POST', '/shipping/zones', world.admin, {
      name, states: [], pincodePrefixes: [],
    }), 201, 'zone').data;
    const ids: string[] = [];
    const list = (filters: Record<string, string>) => world.call('GET', '/shipping/admin/rates/page?' +
      new URLSearchParams({ search: name, zoneId: zone.id, limit: '1', sort: 'price', ...filters }), world.admin);
    try {
      for (const price of [90, 54, 120]) {
        const rate = world.expectStatus(await world.call('POST', '/shipping/rates', world.admin, {
          zoneId: zone.id, vendorId: world.a.id, method: 'EXPRESS',
          minWeightGrams: 100, maxWeightGrams: 1000, price, estimatedDays: 2, freeShippingThreshold: 500,
        }), 201, 'create rate').data;
        ids.push(rate.id);
      }
      const first = world.expectStatus(await list({ scope: 'vendor', weight: '100', band: 'valid' }), 200, 'first rate page');
      assert.equal(first.data[0].id, ids[1]);
      assert.equal(first.data[0].zoneName, name);
      assert.ok(first.data[0].vendorName);
      assert.equal(JSON.parse(first.text).meta.pagination.total, 3);
      const middle = world.expectStatus(await list({
        method: 'EXPRESS', maxDays: '2', vendorId: world.a.id, minPrice: '80', maxPrice: '100',
        weight: '1000', freeShipping: 'configured',
      }), 200, 'filtered rates');
      assert.deepEqual(middle.data.map((rate: Json) => rate.id), [ids[0]]);
      assert.equal((await list({ minPrice: '100', maxPrice: '80' })).status, 422);
      const invalidUpdate = await world.call('PATCH', '/shipping/rates/' + ids[0], world.admin, {
        maxWeightGrams: 0,
      });
      assert.equal(invalidUpdate.status, 422, invalidUpdate.text);
      world.expectStatus(await world.call('PATCH', '/shipping/rates/' + ids[0], world.admin, {
        maxWeightGrams: 1001,
      }), 200, 'edit rate band');
      assert.deepEqual((await list({ band: 'invalid' })).data, []);
      assert.equal(await AuditLog.count({
        where: { action: 'SHIPPING_RATE_UPDATED', actorId: world.admin.id, entityId: ids[0] },
      }), 1);
      const second = world.expectStatus(await list({ page: '2' }), 200, 'next rate page');
      assert.equal(second.data[0].id, ids[0]);
      const legacy = world.expectStatus(await world.call('GET', '/shipping/rates/admin', world.admin), 200, 'legacy rates');
      assert.ok(Array.isArray(legacy.data));
      assert.ok(legacy.data.some((rate: Json) => rate.id === ids[0]));
      assert.equal((await world.call('GET', '/shipping/admin/rates/page', world.a.owner)).status, 403);
    } finally {
      for (const id of ids) await world.call('DELETE', '/shipping/rates/' + id, world.admin);
      await world.call('DELETE', '/shipping/zones/' + zone.id, world.admin);
    }
  });
});
