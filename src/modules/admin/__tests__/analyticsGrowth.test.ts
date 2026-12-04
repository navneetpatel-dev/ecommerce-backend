import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { Product, ReturnRequest, Review, Shipment, SupportTicket, User, Vendor, sequelize } from '@database/models';
import { adminService } from '../admin.service';
import { platformAnalyticsWindow } from '../platformAnalyticsWindow';

it('uses the India calendar day and a 30-day inclusive date range', () => {
  const window = platformAnalyticsWindow(new Date('2026-12-03T21:00:00Z'));
  assert.equal(window.from, '2026-11-05');
  assert.equal(window.to, '2026-12-04');
  assert.equal(window.start.toISOString(), '2026-11-04T18:30:00.000Z');
  assert.equal(window.end.toISOString(), '2026-12-04T18:30:00.000Z');
  const now = new Date('2026-12-03T21:00:00Z');
  assert.equal(platformAnalyticsWindow(now, 14).from, '2026-11-21');
  assert.equal(platformAnalyticsWindow(now, 28).from, '2026-11-07');
});

it('returns no growth comparison with a zero previous period and compares a nonzero baseline', async () => {
  for (const model of [Product, ReturnRequest, Review, Shipment, SupportTicket, User, Vendor]) mock.method(model, 'count', async () => 0);
  let ordersPrevious = 0;
  let revenuePreviousPaise = 0;
  mock.method(sequelize, 'query', async (sql: string) => sql.includes('"ordersCurrent"') ? [{
    ordersCurrent: 4, ordersPrevious, revenueCurrentPaise: 70000, revenuePreviousPaise,
  }] : []);
  try {
    const noBaseline = await adminService.getPlatformAnalytics();
    assert.equal(noBaseline.ordersGrowthPct, null);
    assert.equal(noBaseline.revenueGrowthPct, null);
    ordersPrevious = 2;
    revenuePreviousPaise = 140000;
    const growth = await adminService.getPlatformAnalytics();
    assert.equal(growth.ordersGrowthPct, 100);
    assert.equal(growth.revenueGrowthPct, -50);
  } finally {
    mock.restoreAll();
  }
});
