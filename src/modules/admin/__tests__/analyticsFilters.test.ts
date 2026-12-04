import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { sequelize } from '@database/models';
import { AdminAnalyticsQuerySchema } from '../admin.dto';
import { buildPlatformGmvScope } from '../platformAnalyticsScope';
import { VendorAnalyticsQuerySchema } from '@modules/vendors/vendors.dto';
import { vendorsRepository } from '@modules/vendors/vendors.repository';
import { vendorsService } from '@modules/vendors/vendors.service';

const SAMPLE_UUID = '11111111-1111-4111-8111-111111111111';

it('AdminAnalyticsQuerySchema parses valid filters and coerces empty strings to undefined', () => {
  const parsed = AdminAnalyticsQuerySchema.parse({
    from: '2026-11-01',
    to: '2026-11-30',
    vendorId: SAMPLE_UUID,
    categoryId: '',
    orderStatus: 'DELIVERED',
    paymentMethod: 'COD',
  });
  assert.ok(parsed.from instanceof Date);
  assert.ok(parsed.to instanceof Date);
  assert.equal(parsed.vendorId, SAMPLE_UUID);
  assert.equal(parsed.categoryId, undefined);
  assert.equal(parsed.orderStatus, 'DELIVERED');
  assert.equal(parsed.paymentMethod, 'COD');
});

it('AdminAnalyticsQuerySchema rejects invalid UUIDs and unknown enums', () => {
  assert.throws(() => AdminAnalyticsQuerySchema.parse({ vendorId: 'not-a-uuid' }));
  assert.throws(() => AdminAnalyticsQuerySchema.parse({ orderStatus: 'INVALID' }));
  assert.throws(() => AdminAnalyticsQuerySchema.parse({ paymentMethod: 'BITCOIN' }));
});

it('VendorAnalyticsQuerySchema defaults sortBy to revenue and validates windowDays', () => {
  const parsed = VendorAnalyticsQuerySchema.parse({ windowDays: '90', paymentMethod: 'RAZORPAY' });
  assert.equal(parsed.windowDays, 90);
  assert.equal(parsed.sortBy, 'revenue');
  assert.equal(parsed.paymentMethod, 'RAZORPAY');
  assert.throws(() => VendorAnalyticsQuerySchema.parse({ windowDays: '400' }));
});

it('buildPlatformGmvScope omits order_items join unless categoryId is provided', () => {
  const withoutCat = buildPlatformGmvScope({ vendorId: SAMPLE_UUID, paymentMethod: 'COD' });
  assert.equal(withoutCat.categoryJoin, '');
  assert.ok(withoutCat.whereSql.includes('s."vendorId" = :vendorId'));
  assert.ok(withoutCat.whereSql.includes('o."paymentMethod" = :paymentMethod'));
  assert.equal(withoutCat.replacements.vendorId, SAMPLE_UUID);

  const withCat = buildPlatformGmvScope({ categoryId: SAMPLE_UUID });
  assert.ok(withCat.categoryJoin.includes('order_items oi'));
  assert.ok(withCat.whereSql.includes('= :categoryId'));
});

it('vendorsService.getDashboardAnalytics forwards sortBy=units and rejects inverted date ranges', async () => {
  mock.method(vendorsRepository, 'findById', async () => ({ id: SAMPLE_UUID }));
  const sqlCalls: string[] = [];
  mock.method(sequelize, 'query', async (sql: string) => {
    sqlCalls.push(sql);
    return [];
  });
  try {
    await vendorsService.getDashboardAnalytics(SAMPLE_UUID, {
      windowDays: 7,
      categoryId: SAMPLE_UUID,
      paymentMethod: 'COD',
      sortBy: 'units',
    });
    assert.ok(sqlCalls.some((sql) => sql.includes('"unitsSold" DESC')));
    assert.ok(sqlCalls.some((sql) => sql.includes('o."paymentMethod" = :paymentMethod')));

    await assert.rejects(
      () =>
        vendorsService.getDashboardAnalytics(SAMPLE_UUID, {
          from: new Date('2026-12-10T00:00:00Z'),
          to: new Date('2026-12-01T00:00:00Z'),
        }),
      /range/i,
    );
  } finally {
    mock.restoreAll();
  }
});
