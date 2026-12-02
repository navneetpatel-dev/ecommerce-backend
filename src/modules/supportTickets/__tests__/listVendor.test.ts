import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { Op } from 'sequelize';
import { ROLES } from '@core/constants/statuses';
import { SupportTicketsService } from '@modules/supportTickets/supportTickets.service';

describe('SupportTicketsService.listVendor', () => {
  it('includes both tickets assigned to the vendor and tickets opened by the vendor, and preserves search filter', async () => {
    const service = new SupportTicketsService();
    let capturedWhere: Record<symbol | string, unknown> | null = null;
    const listMock = mock.method(
      service as unknown as { listWithKeyset: (where: Record<symbol | string, unknown>) => Promise<unknown> },
      'listWithKeyset',
      async (where: Record<symbol | string, unknown>) => {
        capturedWhere = where;
        return { items: [], nextCursor: null };
      },
    );

    const vendorActor = {
      id: 'user-vendor-1',
      vendorId: 'vendor-1',
      role: { name: ROLES.VENDOR_OWNER },
    };

    await service.listVendor(vendorActor, { limit: 20, direction: 'older' });
    assert.ok(capturedWhere);
    assert.deepEqual((capturedWhere as Record<symbol, unknown>)[Op.or], [
      { relatedVendorId: 'vendor-1' },
      { customerId: 'user-vendor-1' },
    ]);

    await service.listVendor(vendorActor, {
      limit: 20,
      direction: 'older',
      search: 'payout',
    });
    assert.ok(capturedWhere);
    const andList = (capturedWhere as Record<symbol, unknown>)[Op.and] as Array<Record<symbol, unknown>>;
    assert.equal(Array.isArray(andList), true);
    assert.equal(andList.length, 2);
    assert.deepEqual(andList[0]?.[Op.or], [
      { relatedVendorId: 'vendor-1' },
      { customerId: 'user-vendor-1' },
    ]);
    assert.deepEqual(andList[1]?.[Op.or], [
      { subject: { [Op.iLike]: '%payout%' } },
      { ticketNumber: { [Op.iLike]: '%payout%' } },
    ]);

    listMock.mock.restore();
  });
});
