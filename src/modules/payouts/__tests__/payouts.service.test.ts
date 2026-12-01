import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { Op } from 'sequelize';
import { sequelize } from '@database/models';
import { CommissionLedger } from '@database/models/commissionLedger.model';
import { OrderItem } from '@database/models/orderItem.model';
import { Payout } from '@database/models/payout.model';
import { SubOrder } from '@database/models/subOrder.model';
import { Vendor } from '@database/models/vendor.model';
import { User } from '@database/models/user.model';
import { Role } from '@database/models/role.model';
import { TdsLedger } from '@database/models/tdsLedger.model';
import { settingsService } from '@modules/settings/settings.service';
import { payoutsService } from '../payouts.service';
import { ORDER_STATUS, RETURN_STATUS } from '@core/constants/statuses';

describe('PayoutsService.process return-window and dispute hold', () => {
  beforeEach(() => {
    // The run reads every vendor's state in one batched `Vendor.findAll` for its
    // commission GST (CGST + SGST or IGST); per-vendor lookups still use findByPk.
    // Tests that care mock their own vendor after this.
    mock.method(Vendor, 'findAll', async (options: { where?: { id?: Record<symbol, string[]> } }) => {
      const ids = options.where?.id?.[Op.in] ?? [];
      return ids.map((id) => ({ id, state: null })) as never;
    });
    mock.method(
      Vendor,
      'findByPk',
      async () =>
        ({
          state: null,
          businessName: 'Store',
          bankDetails: { bankName: 'Test Bank', accountHolderName: 'Fixture', accountNumber: '123456789', ifscCode: 'TEST0000001' },
        }) as never,
    );
  });

  afterEach(() => {
    mock.restoreAll();
  });

  function subOrderInclude(options: { include?: unknown }) {
    const include = options.include as Array<{
      model: unknown;
      where?: Record<string, unknown>;
      include?: unknown[];
    }>;
    return include.find((inc) => inc.model === SubOrder);
  }

  function literalSql(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object' && 'val' in value) {
      return String((value as { val: unknown }).val);
    }
    return JSON.stringify(value);
  }

  function filterSql(options: { include?: unknown }): string {
    const sub = subOrderInclude(options);
    const and = sub?.where?.[Op.and] as unknown[] | undefined;
    return literalSql(and?.[0] ?? sub?.where);
  }

  it('applies a 7-day deliveredAt cutoff and open-return exclusion on the candidate scan', async () => {
    const calls: Array<{ include?: unknown }> = [];
    mock.method(settingsService, 'getPlatformSettings', async () => ({
      tdsRatePercent: 1,
      defaultReturnWindow: 7,
    }));
    mock.method(CommissionLedger, 'findAll', async (options: { include?: unknown }) => {
      calls.push(options);
      return [];
    });

    await payoutsService.process('actor-1');

    assert.equal(calls.length, 1);
    const sub = subOrderInclude(calls[0]!);
    assert.ok(sub);
    assert.equal(sub.where?.status, ORDER_STATUS.DELIVERED);

    const shipment = (sub.include ?? []).find((inc) => (inc as { as?: string }).as === 'shipment') as {
      required?: boolean;
      where?: { deliveredAt?: { [Op.lte]?: Date; [Op.ne]?: null } };
    };
    assert.equal(shipment?.required, true);
    const cutoff = shipment?.where?.deliveredAt?.[Op.lte];
    assert.ok(cutoff instanceof Date);
    const expected = Date.now() - 7 * 24 * 60 * 60 * 1000;
    assert.ok(Math.abs(cutoff.getTime() - expected) < 5_000);

    const sql = filterSql(calls[0]!);
    assert.match(sql, new RegExp(`'${RETURN_STATUS.APPROVED}'`));
    assert.match(sql, new RegExp(`'${RETURN_STATUS.REQUESTED}'`));
    assert.match(sql, new RegExp(`'${RETURN_STATUS.PICKUP_SCHEDULED}'`));
    assert.match(sql, new RegExp(`'${RETURN_STATUS.RECEIVED}'`));
    assert.equal(sql.includes(`'${RETURN_STATUS.CLOSED}'`), false);
    assert.equal(sql.includes(`'${RETURN_STATUS.REFUNDED}'`), false);
  });

  it('uses the same eligibility include on the locked in-transaction query', async () => {
    const calls: Array<{ include?: unknown; lock?: unknown }> = [];
    mock.method(settingsService, 'getPlatformSettings', async () => ({
      tdsRatePercent: 1,
      defaultReturnWindow: 7,
    }));
    mock.method(CommissionLedger, 'findAll', async (options: { include?: unknown; lock?: unknown }) => {
      calls.push(options);
      if (calls.length === 1) {
        return [
          {
            id: 'cl-1',
            vendorId: 'vendor-1',
            createdAt: new Date(),
            netPayoutAmountPaise: 10000,
            commissionAmountPaise: 1000,
            taxableAmountPaise: 11000,
          },
        ] as never;
      }
      return [];
    });
    mock.method(sequelize, 'transaction', async (callback: (t: { LOCK: { UPDATE: string } }) => Promise<unknown>) => {
      return callback({ LOCK: { UPDATE: 'UPDATE' } });
    });
    mock.method(
      Payout,
      'create',
      async (fields: { id?: string; status?: string; amount?: number }) =>
        ({
          id: 'payout-fail',
          amount: fields.amount ?? 100,
          ...fields,
        }) as never,
    );
    mock.method(
      Vendor,
      'findByPk',
      async () =>
        ({
          businessName: 'Store',
          bankDetails: { bankName: 'Test Bank', accountHolderName: 'Fixture', accountNumber: '123456789', ifscCode: 'TEST0000001' },
        }) as never,
    );
    mock.method(User, 'findOne', async () => null);
    mock.method(Role, 'findOne', async () => null);

    await payoutsService.process('actor-1');

    assert.ok(calls.length >= 2);
    assert.equal(filterSql(calls[0]!), filterSql(calls[1]!));
    assert.ok(calls[1]?.lock);
    const scanSub = subOrderInclude(calls[0]!);
    const lockedSub = subOrderInclude(calls[1]!);
    assert.deepEqual(scanSub?.include, lockedSub?.include);
    assert.equal(scanSub?.where?.status, ORDER_STATUS.DELIVERED);
  });

  it('records a failed batch at what it would have paid, summed in paise', async () => {
    const created: Array<{ status?: string; amount?: number }> = [];
    mock.method(settingsService, 'getPlatformSettings', async () => ({
      tdsRatePercent: 0,
      commissionGstRatePercent: 18,
      defaultReturnWindow: 7,
    }));
    mock.method(CommissionLedger, 'findAll', async () => {
      return [
        {
          id: 'cl-a',
          vendorId: 'vendor-1',
          createdAt: new Date(),
          netPayoutAmountPaise: '89000',
          commissionAmountPaise: '10000',
          taxableAmountPaise: '99000',
        },
        {
          id: 'cl-b',
          vendorId: 'vendor-1',
          createdAt: new Date(),
          netPayoutAmountPaise: 20001,
          commissionAmountPaise: 0,
          taxableAmountPaise: 20001,
        },
      ] as never;
    });
    mock.method(sequelize, 'transaction', async (callback: (t: { LOCK: { UPDATE: string } }) => Promise<unknown>) => {
      return callback({ LOCK: { UPDATE: 'UPDATE' } });
    });
    mock.method(Payout, 'create', async (fields: { status?: string; amount?: number }) => {
      created.push(fields);
      return { id: 'payout-fail', ...fields } as never;
    });
    // The vendor lookup inside the payout transaction fails: the batch fails.
    let vendorLookups = 0;
    mock.method(Vendor, 'findByPk', async () => {
      vendorLookups += 1;
      if (vendorLookups === 1) throw new Error('database unavailable');
      return {
        businessName: 'Store',
        bankDetails: { bankName: 'Test Bank', accountHolderName: 'Fixture', accountNumber: '123456789', ifscCode: 'TEST0000001' },
      } as never;
    });
    mock.method(User, 'findOne', async () => null);
    mock.method(Role, 'findOne', async () => null);

    await payoutsService.process('actor-1');

    // The batch is recorded as FAILED at what it would have paid: 890.00 + 200.01 (summed in paise; BIGINT arrives as a string) less
    // 18% GST on the ₹100 commission — not the gross 1090.01.
    assert.equal(created.length, 1);
    assert.equal(created[0]?.amount, 1072.01);
  });

  it('records nothing when another run already settled the batch', async () => {
    mock.method(settingsService, 'getPlatformSettings', async () => ({ tdsRatePercent: 0, defaultReturnWindow: 7 }));
    let scans = 0;
    mock.method(CommissionLedger, 'findAll', async () => {
      scans += 1;
      // The scan saw the rows; by the time their locks were free, the other run had paid them.
      if (scans > 1) return [];
      return [
        {
          id: 'cl-a',
          vendorId: 'vendor-1',
          createdAt: new Date(),
          netPayoutAmountPaise: 10000,
          commissionAmountPaise: 0,
          taxableAmountPaise: 10000,
        },
      ] as never;
    });
    mock.method(sequelize, 'transaction', async (callback: (t: { LOCK: { UPDATE: string } }) => Promise<unknown>) =>
      callback({ LOCK: { UPDATE: 'UPDATE' } }),
    );
    const create = mock.method(Payout, 'create', async () => ({ id: 'payout-x' }) as never);

    const created = await payoutsService.process('actor-1');

    assert.equal(created.length, 0);
    assert.equal(create.mock.callCount(), 0, 'no FAILED payout and no failure notice');
  });

  it('leaves sales delivered after the payout-cycle boundary for the next run', async () => {
    mock.method(settingsService, 'getPlatformSettings', async () => ({
      tdsRatePercent: 0,
      commissionGstRatePercent: 18,
      defaultReturnWindow: 7,
      payoutCycle: 'MONTHLY',
    }));
    const delivered = (daysAgo: number) => ({ shipment: { deliveredAt: new Date(Date.now() - daysAgo * 86_400_000) } });
    const rows = [
      // Delivered long before this month began: settled.
      {
        id: 'cl-old',
        vendorId: 'vendor-1',
        subOrderId: 'so-old',
        createdAt: new Date(),
        netPayoutAmountPaise: 10000,
        commissionAmountPaise: 0,
        taxableAmountPaise: 10000,
        referenceType: null,
        SubOrder: { orderId: 'o-1', ...delivered(90) },
      },
      // Delivered after the 1st of this month: waits for the next monthly run.
      {
        id: 'cl-new',
        vendorId: 'vendor-1',
        subOrderId: 'so-new',
        createdAt: new Date(),
        netPayoutAmountPaise: 20000,
        commissionAmountPaise: 0,
        taxableAmountPaise: 20000,
        referenceType: null,
        SubOrder: { orderId: 'o-2', deliveredAt: undefined, shipment: { deliveredAt: new Date() } },
      },
    ];
    const lockedIds: string[][] = [];
    mock.method(OrderItem, 'findAll', async () => [] as never);
    mock.method(CommissionLedger, 'findAll', async (options: { where?: { id?: Record<symbol, string[]> } }) => {
      const ids = options.where?.id?.[Op.in];
      if (ids) {
        lockedIds.push(ids);
        return rows.filter((row) => ids.includes(row.id)) as never;
      }
      return rows as never;
    });
    mock.method(sequelize, 'transaction', async (callback: (t: { LOCK: { UPDATE: string } }) => Promise<unknown>) =>
      callback({ LOCK: { UPDATE: 'UPDATE' } }),
    );
    mock.method(Payout, 'create', async () => ({ id: 'payout-x' }) as never);
    mock.method(CommissionLedger, 'update', async () => [1] as never);

    await payoutsService.process('actor-1').catch(() => undefined);

    // Only the old sale was ever considered for settlement.
    assert.ok(lockedIds.length > 0);
    assert.deepEqual(lockedIds[0], ['cl-old']);
  });

  it('carries ledgers forward when vendor-borne cashback cost exceeds the sales', async () => {
    mock.method(settingsService, 'getPlatformSettings', async () => ({
      tdsRatePercent: 0,
      commissionGstRatePercent: 18,
      defaultReturnWindow: 7,
    }));
    const rows = [
      {
        id: 'cl-sale',
        vendorId: 'vendor-1',
        subOrderId: 'so-1',
        createdAt: new Date(),
        netPayoutAmountPaise: 3000,
        commissionAmountPaise: 0,
        taxableAmountPaise: 3000,
        referenceType: null,
      },
      {
        id: 'cl-cost',
        vendorId: 'vendor-1',
        subOrderId: 'so-1',
        createdAt: new Date(),
        netPayoutAmountPaise: -5000,
        commissionAmountPaise: -5000,
        referenceType: 'CashbackCost',
      },
    ];
    mock.method(CommissionLedger, 'findAll', async () => rows as never);
    const settled = mock.method(CommissionLedger, 'update', async () => [0] as never);
    mock.method(sequelize, 'transaction', async (callback: (t: { LOCK: { UPDATE: string } }) => Promise<unknown>) => {
      return callback({ LOCK: { UPDATE: 'UPDATE' } });
    });
    const payouts = mock.method(Payout, 'create', async () => ({ id: 'payout-x' }) as never);

    const created = await payoutsService.process('actor-1');

    // ₹30 of sales less ₹50 of cashback cost: no payout (not even a FAILED one), and
    // both ledgers stay PENDING so the cost nets against the next sales.
    assert.deepEqual(created, []);
    assert.equal(payouts.mock.callCount(), 0);
    assert.equal(settled.mock.callCount(), 0);
  });

  it('withholds TDS at the rate in force at the payout, and stamps it on the sale', async () => {
    // The sale was placed at 1%; the rate is 0.1% when the payout deducts it.
    mock.method(settingsService, 'getPlatformSettings', async () => ({
      tdsRatePercent: 0.1,
      commissionGstRatePercent: 18,
      defaultReturnWindow: 7,
    }));
    const rows = [
      {
        id: 'cl-sale',
        vendorId: 'vendor-1',
        subOrderId: 'so-1',
        createdAt: new Date(),
        netPayoutAmountPaise: 107500,
        commissionAmountPaise: 0,
        taxableAmountPaise: 100000,
        tdsRatePercent: '1.000',
        referenceType: null,
        SubOrder: { orderId: 'order-1' },
      },
    ];
    mock.method(CommissionLedger, 'findAll', async () => rows as never);
    const ledgerUpdates = mock.method(CommissionLedger, 'update', async () => [1] as never);
    mock.method(sequelize, 'transaction', async (callback: (t: { LOCK: { UPDATE: string } }) => Promise<unknown>) => {
      return callback({ LOCK: { UPDATE: 'UPDATE' } });
    });
    const payouts = mock.method(Payout, 'create', async (fields: Record<string, unknown>) => {
      return { id: 'payout-1', ...fields } as never;
    });
    const tds = mock.method(TdsLedger, 'create', async () => ({}) as never);
    mock.method(User, 'findOne', async () => null);
    mock.method(Role, 'findOne', async () => null);

    await payoutsService.process('actor-1');

    assert.equal(tds.mock.callCount(), 1);
    const tdsRow = tds.mock.calls[0]!.arguments[0] as Record<string, unknown>;
    assert.equal(tdsRow.ratePercent, 0.1);
    assert.equal(tdsRow.taxableAmountPaise, 100000);
    assert.equal(tdsRow.tdsAmountPaise, 100);
    // ₹1,075 net less ₹1 TDS.
    assert.equal(payouts.mock.calls[0]!.arguments[0].amount, 1074);
    // The sale keeps the rate it was deducted at, for a later return to reverse.
    const stamped = ledgerUpdates.mock.calls.find((call) => (call.arguments[0] as Record<string, unknown>).tdsRatePercent !== undefined);
    assert.equal((stamped!.arguments[0] as Record<string, unknown>).tdsRatePercent, 0.1);
    // The payout records what the amount is made of.
    const payoutFields = payouts.mock.calls[0]!.arguments[0] as Record<string, unknown>;
    assert.equal(payoutFields.grossPaise, 107500);
    assert.equal(payoutFields.tdsPaise, 100);
    assert.equal(payoutFields.commissionGstPaise, 0);
    assert.equal(payoutFields.adjustmentPaise, 0);
    // Filed in the month the payout deducts it (IST), not the sale's.
    assert.equal(tdsRow.period, new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 7));
  });

  it('records a negative TDS row when a return after payout gives the TDS back', async () => {
    mock.method(settingsService, 'getPlatformSettings', async () => ({
      tdsRatePercent: 0.1,
      commissionGstRatePercent: 18,
      defaultReturnWindow: 7,
    }));
    const rows = [
      {
        id: 'cl-sale-2',
        vendorId: 'vendor-1',
        subOrderId: 'so-2',
        createdAt: new Date(),
        netPayoutAmountPaise: 107500,
        commissionAmountPaise: 0,
        taxableAmountPaise: 100000,
        tdsRatePercent: '0.100',
        referenceType: null,
        SubOrder: { orderId: 'order-2' },
      },
      {
        // An earlier sale, paid at 1%, returned since.
        id: 'cl-return-1',
        vendorId: 'vendor-1',
        subOrderId: 'so-1',
        createdAt: new Date(),
        netPayoutAmountPaise: -53750,
        commissionAmountPaise: 0,
        taxableAmountPaise: -50000,
        tdsRatePercent: '1.000',
        referenceType: 'ReturnClawback',
        SubOrder: { orderId: 'order-1' },
      },
    ];
    mock.method(CommissionLedger, 'findAll', async () => rows as never);
    mock.method(CommissionLedger, 'update', async () => [2] as never);
    mock.method(sequelize, 'transaction', async (callback: (t: { LOCK: { UPDATE: string } }) => Promise<unknown>) => {
      return callback({ LOCK: { UPDATE: 'UPDATE' } });
    });
    const payouts = mock.method(Payout, 'create', async (fields: Record<string, unknown>) => {
      return { id: 'payout-2', ...fields } as never;
    });
    const tds = mock.method(TdsLedger, 'create', async () => ({}) as never);
    mock.method(User, 'findOne', async () => null);
    mock.method(Role, 'findOne', async () => null);

    await payoutsService.process('actor-1');

    const tdsRows = tds.mock.calls.map((call) => call.arguments[0] as Record<string, unknown>);
    assert.deepEqual(
      tdsRows.map((row) => [row.commissionLedgerId, row.taxableAmountPaise, row.ratePercent, row.tdsAmountPaise]),
      [
        ['cl-sale-2', 100000, 0.1, 100],
        ['cl-return-1', -50000, 1, -500],
      ],
    );
    // 107500 − 100 TDS − 53750 returned + 500 TDS given back.
    assert.equal(payouts.mock.calls[0]!.arguments[0].amount, 541.5);
  });
});
