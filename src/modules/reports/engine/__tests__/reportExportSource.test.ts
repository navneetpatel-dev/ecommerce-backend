import assert from 'node:assert/strict';
import { describe, it, mock, afterEach } from 'node:test';
import { ValidationError } from '@core/errors/ValidationError';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { EngineReportQuerySchema } from '../../reports.dto';
import { reportEngine } from '../reportEngine';
import { ROLES } from '@core/constants/statuses';
import { resolveReportExportSource } from '../reportExportSource';
import type { ExportActor } from '@core/export';

const admin: ExportActor = {
  id: 'admin-1',
  vendorId: null,
  roleName: ROLES.SUPER_ADMIN,
  permissions: [],
};

describe('resolveReportExportSource', () => {
  afterEach(() => mock.restoreAll());

  it('throws NotFoundError for an unknown report type', async () => {
    await assert.rejects(
      () => resolveReportExportSource(admin, 'does-not-exist', { from: '2025-01-01', to: '2025-01-31' }),
      NotFoundError,
    );
  });

  it('throws ValidationError for an unparseable date range', async () => {
    await assert.rejects(
      () => resolveReportExportSource(admin, 'gmv-sales', { from: 'not-a-date', to: 'also-bad' }),
      (err: unknown) => err instanceof ValidationError && err.message === ERROR_MESSAGES.REPORT_DATES_REQUIRED,
    );
  });

  it('validates the same report-specific status for rows and both export paths', async () => {
    const from = '2025-01-01';
    const to = '2025-01-31';
    const query = { from: new Date(from), to: new Date(to), status: 'SHIPPED' };
    const options = reportEngine.catalog(admin).find((item) => item.type === 'vendor-payout-statement')?.statusFilter;
    assert.ok(Array.isArray(options));
    assert.ok(options.includes('PAID'));
    assert.ok(!options.includes('SHIPPED'));
    const invalidStatus = (err: unknown) =>
      err instanceof ValidationError && err.message === ERROR_MESSAGES.REPORT_INVALID_STATUS;
    await assert.rejects(() => reportEngine.runJson(admin, 'vendor-payout-statement', query), invalidStatus);
    await assert.rejects(() => reportEngine.runExportDirect(admin, 'vendor-payout-statement', query), invalidStatus);
    await assert.rejects(
      () => resolveReportExportSource(admin, 'vendor-payout-statement', { from, to, status: 'SHIPPED' }),
      invalidStatus,
    );
  });

  it('describes missing date fields in the report request', () => {
    const parsed = EngineReportQuerySchema.safeParse({ from: '', to: '2025-01-31' });
    assert.equal(parsed.success, false);
    if (!parsed.success) assert.equal(parsed.error.issues[0]?.message, ERROR_MESSAGES.REPORT_DATES_REQUIRED);
    assert.ok(EngineReportQuerySchema.safeParse({ from: new Date('2025-01-01'), to: new Date('2025-01-31') }).success);
  });

  it('forbids a customer from vendor report types', async () => {
    const customer: ExportActor = { id: 'customer-1', vendorId: null, roleName: ROLES.CUSTOMER, permissions: [] };
    await assert.rejects(
      () =>
        resolveReportExportSource(customer, 'vendor-sales', {
          from: '2025-01-01',
          to: '2025-12-31',
        }),
      (err: unknown) =>
        err instanceof ForbiddenError && err.message === ERROR_MESSAGES.REPORT_FORBIDDEN,
    );
  });
});
