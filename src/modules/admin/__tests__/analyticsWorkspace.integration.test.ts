import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Order, SubOrder } from '@database/models';
import { istDateString, istStartOfDay } from '@modules/pricing/istCalendar';
import { SKIP_ON_DEV_DB, startCatalogWorld, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

describe('Analytics workspace parity and export scope', { skip: SKIP_ON_DEV_DB }, () => {
  let world: CatalogWorld;

  before(async () => { world = await startCatalogWorld(); });
  after(async () => { await world?.close(); });

  it('returns the same scoped metrics and exports for the signed-in store', async () => {
    const [alpha, beta] = await Promise.all([world.createVendor(), world.createVendor()]);
    // The parallel checkout analytics suite measures platform-wide changes 22 days ago.
    const date = new Date(istStartOfDay(new Date()).getTime() - 23 * 86_400_000 + 1_000);
    const day = istDateString(date);
    const order = await Order.create({
      userId: world.customer.id,
      shippingAddressId: world.addressId,
      totalAmount: 3000,
      paymentMethod: 'COD',
      paymentStatus: 'PENDING',
      status: 'CONFIRMED',
      createdAt: date,
    });
    await SubOrder.bulkCreate([
      { orderId: order.id, vendorId: alpha.id, subtotalPaise: 120_000, status: 'DELIVERED', createdAt: date },
      { orderId: order.id, vendorId: beta.id, subtotalPaise: 180_000, status: 'CONFIRMED', createdAt: date },
    ]);

    const workspace = '/vendors/dashboard/analytics/workspace';
    const range = `from=${day}&to=${day}`;
    const admin = await world.call('GET', `/admin/analytics/platform?${range}&vendorId=${alpha.id}`, world.admin);
    const vendor = await world.call('GET', `${workspace}?${range}&vendorId=${beta.id}`, alpha.owner);
    assert.equal(admin.status, 200, admin.text);
    assert.equal(vendor.status, 200, vendor.text);
    assert.deepEqual(vendor.data, admin.data);
    assert.equal(vendor.data.gmv, 1200);
    assert.equal(vendor.data.totalCustomers, 1);
    assert.equal(vendor.data.totalVendors, 1);
    assert.deepEqual(vendor.data.ordersByStatus, [{ status: "DELIVERED", count: 1 }]);
    assert.deepEqual(vendor.data.orderVolume, [{ date: day, count: 1, revenue: 1200 }]);
    assert.equal((await world.call('GET', workspace, world.customer)).status, 403);
    assert.equal((await world.call('GET', workspace, world.admin)).status, 403);

    const exportPath = '/vendors/dashboard/analytics/export';
    const csv = await world.call('GET', `${exportPath}?${range}&format=csv`, alpha.owner);
    const adminCsv = await world.call('GET', `/admin/analytics/platform/export?${range}&vendorId=${alpha.id}&format=csv`, world.admin);
    assert.equal(csv.status, 200, csv.text);
    assert.equal(csv.text, adminCsv.text);
    assert.match(csv.text, /Vendor order status DELIVERED/);
    assert.match(csv.text, /GMV \(in range\).*1200/);
    assert.match(csv.text, /Vendors \(current\),1,Vendors,/);
    assert.match(csv.text, /GMV growth vs previous period,,%,/);
    assert.match(csv.text, /Top vendor:.*100,% of GMV,1200/);
    assert.match(csv.text, /Delivery SLA target,72,Hours,/);
    assert.equal((await world.call('GET', `${exportPath}?${range}&vendorId=${beta.id}&format=csv`, alpha.owner)).status, 403);
    assert.equal((await world.call('GET', exportPath, world.customer)).status, 403);

    for (const [format, prefix] of [['pdf', '%PDF'], ['xlsx', 'PK']]) {
      const download = await world.call('GET', `${exportPath}?${range}&format=${format}`, alpha.owner);
      assert.equal(download.status, 200, `${format} failed with HTTP ${download.status}`);
      assert.ok(download.text.startsWith(prefix));
    }
  });
});
