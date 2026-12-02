import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { sequelize } from '@database/models';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { settingsService } from '@modules/settings/settings.service';
import { returnsService } from '../returns.service';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { REFUND_STATUS, RETURN_STATUS, ROLES } from '@core/constants/statuses';

describe('ReturnsService vendor access', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  function stubSettings() {
    mock.method(settingsService, 'getPlatformSettings', async () => ({
      refundSlaBusinessDays: 5,
    }));
  }

  function stubReturn(vendorId: string) {
    const plain = {
      id: 'rr-1',
      userId: 'customer-1',
      subOrder: { id: 'sub-1', vendorId },
      photoUrls: [],
    };
    mock.method(ReturnRequest, 'findByPk', async () => ({
      ...plain,
      get: () => plain,
    }) as unknown as ReturnRequest);
  }

  it('allows a vendor to read a return on their own suborder', async () => {
    stubSettings();
    stubReturn('vendor-1');

    const result = await returnsService.getById('rr-1', {
      id: 'vendor-user-1',
      roleId: 'role-vendor',
      role: { name: ROLES.VENDOR_OWNER },
      vendorId: 'vendor-1',
    });
    assert.equal(result.id, 'rr-1');
  });

  it("rejects a vendor reading another vendor's return", async () => {
    stubSettings();
    stubReturn('vendor-other');
    mock.method(sequelize, 'query', async () => []);

    await assert.rejects(
      () =>
        returnsService.getById('rr-1', {
          id: 'vendor-user-1',
          roleId: 'role-vendor',
          role: { name: ROLES.VENDOR_OWNER },
          vendorId: 'vendor-1',
        }),
      (err: unknown) => err instanceof ForbiddenError,
    );
  });

  it('listForVendor scopes the SubOrder join to vendorId', async () => {
    stubSettings();
    let captured: { include?: Array<{ as?: string; where?: { vendorId?: string }; required?: boolean }> } | null =
      null;
    mock.method(ReturnRequest, 'findAndCountAll', async (options: typeof captured) => {
      captured = options;
      return { rows: [], count: 0 };
    });

    await returnsService.listForVendor('vendor-1', { page: 1, limit: 20 });
    const subInclude = captured?.include?.find((inc) => inc.as === 'subOrder');
    assert.ok(subInclude);
    assert.equal(subInclude.required, true);
    assert.equal(subInclude.where?.vendorId, 'vendor-1');
  });
});

describe('ReturnsService admin refund list', () => {
  afterEach(() => mock.restoreAll());

  it('includes the card amounts used to show Retry refund on failed returns', async () => {
    mock.method(settingsService, 'getPlatformSettings', async () => ({ refundSlaBusinessDays: 5 }));
    const rows = ['140.70', null].map((razorpayRefundAmount, index) => {
      const plain = {
        id: String(index),
        status: RETURN_STATUS.RECEIVED,
        refundStatus: REFUND_STATUS.FAILED,
        razorpayRefundAmount,
      };
      return { ...plain, get: () => plain };
    });
    mock.method(ReturnRequest, 'findAndCountAll', async () => ({ rows, count: rows.length }));

    const result = await returnsService.listAll({ page: 1, limit: 20 });
    assert.deepEqual(result.returns.map((row) => row.razorpayRefundAmount), [140.7, 0]);
  });
});
