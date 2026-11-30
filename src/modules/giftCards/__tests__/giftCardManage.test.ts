import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { Op } from 'sequelize';
import { sequelize } from '@database/models';
import { AuditLog } from '@database/models/auditLog.model';
import { GiftCard } from '@database/models/giftCard.model';
import { ValidationError } from '@core/errors/ValidationError';
import { istDateString } from '@modules/pricing/istCalendar';
import { AdminIssueGiftCardSchema, ExtendGiftCardExpirySchema, PurchaseGiftCardSchema } from '@modules/giftCards/giftCards.dto';
import { GIFT_CARD_STATUS } from '@core/constants/statuses';
import { settingsService } from '@modules/settings/settings.service';
import { notificationsService } from '@modules/notifications/notifications.service';
import { giftCardsAdminService } from '@modules/giftCards/giftCardsAdmin.service';
import { giftCardAccountsService } from '@modules/giftCards/giftCardAccounts.service';
import { effectiveGiftCardStatus } from '@modules/giftCards/giftCardViews';

const DAY = 86_400_000;

function card(overrides: Record<string, unknown> = {}) {
  const updates: Array<Record<string, unknown>> = [];
  const row = {
    id: 'gc1',
    code: 'GIFTABCD1234',
    amount: '1500.00',
    status: GIFT_CARD_STATUS.ACTIVE,
    purchaserId: 'buyer',
    recipientEmail: 'friend@example.com',
    recipientName: null,
    message: null,
    paidAt: new Date(),
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + DAY),
    redeemedAt: null,
    update: async (values: Record<string, unknown>) => {
      updates.push(values);
      Object.assign(row, values);
      return row;
    },
    ...overrides,
  };
  return { row, updates };
}

function stubTransaction() {
  mock.method(sequelize, 'transaction', async (callback: (t: unknown) => Promise<unknown>) =>
    callback({ LOCK: { UPDATE: 'UPDATE' }, afterCommit: () => undefined }),
  );
}

describe('effective gift card status', () => {
  it('reads an ACTIVE card past its expiry as EXPIRED and leaves the rest alone', () => {
    const past = new Date(Date.now() - DAY);
    assert.equal(effectiveGiftCardStatus({ status: 'ACTIVE', expiresAt: past } as never), 'EXPIRED');
    assert.equal(effectiveGiftCardStatus({ status: 'REDEEMED', expiresAt: past } as never), 'REDEEMED');
    assert.equal(effectiveGiftCardStatus({ status: 'ACTIVE', expiresAt: new Date(Date.now() + DAY) } as never), 'ACTIVE');
  });
});

describe('admin gift card deactivation', () => {
  afterEach(() => mock.restoreAll());

  it('cancels an active card and writes the reason to the audit log', async () => {
    stubTransaction();
    const { row, updates } = card();
    mock.method(GiftCard, 'findByPk', async () => row as never);
    const audits: Array<Record<string, unknown>> = [];
    mock.method(AuditLog, 'create', async (values: Record<string, unknown>) => {
      audits.push(values);
      return {} as never;
    });

    const view = await giftCardsAdminService.cancel('admin1', 'gc1', 'Reported as fraud');
    assert.equal(view.status, GIFT_CARD_STATUS.CANCELLED);
    assert.equal(updates[0]?.status, GIFT_CARD_STATUS.CANCELLED);
    assert.equal(audits[0]?.action, 'GIFT_CARD_CANCELLED');
    assert.equal((audits[0]?.metadata as { reason: string }).reason, 'Reported as fraud');
  });

  for (const [label, overrides] of [
    ['redeemed', { status: GIFT_CARD_STATUS.REDEEMED }],
    ['already cancelled', { status: GIFT_CARD_STATUS.CANCELLED }],
    ['past its expiry', { expiresAt: new Date(Date.now() - DAY) }],
  ] as const) {
    it(`refuses a card that is ${label}`, async () => {
      stubTransaction();
      const { row, updates } = card(overrides);
      mock.method(GiftCard, 'findByPk', async () => row as never);
      await assert.rejects(giftCardsAdminService.cancel('admin1', 'gc1', 'reason'), { statusCode: 409 });
      assert.deepEqual(updates, []);
    });
  }
});

describe('admin gift card list filters by the status it shows', () => {
  afterEach(() => mock.restoreAll());

  async function whereFor(status: string) {
    const calls: Array<{ where: Record<symbol, unknown[]> }> = [];
    mock.method(GiftCard, 'findAndCountAll', async (options: { where: Record<symbol, unknown[]> }) => {
      calls.push(options);
      return { rows: [], count: 0 } as never;
    });
    await giftCardsAdminService.list({ page: 1, limit: 20, status: status as never });
    return calls[0]!.where[Op.and]![0] as Record<string | symbol, unknown>;
  }

  it('ACTIVE includes cards without an expiry and excludes past expiry dates', async () => {
    const where = await whereFor('ACTIVE');
    assert.equal(where.status, 'ACTIVE');
    const either = where[Op.or] as Array<{ expiresAt: null | Record<symbol, Date> }>;
    assert.equal(either[0]?.expiresAt, null);
    assert.ok(either[1]?.expiresAt?.[Op.gte] instanceof Date);
  });

  it('EXPIRED includes ACTIVE cards past their expiry', async () => {
    const where = await whereFor('EXPIRED');
    const either = where[Op.or] as Array<Record<string, unknown>>;
    assert.deepEqual(either[0], { status: 'EXPIRED' });
    assert.equal(either[1]?.status, 'ACTIVE');
  });
});

describe('admin expiry choices', () => {
  afterEach(() => mock.restoreAll());

  it('requires expiry date for admin issuance and parses a date as end of day in India', () => {
    const fields = { amount: 500, recipientEmail: 'gift@example.com', reason: 'Support compensation' };
    assert.equal(AdminIssueGiftCardSchema.safeParse(fields).success, false);
    assert.equal(AdminIssueGiftCardSchema.safeParse({ ...fields, expiresAt: '' }).success, false);
    const parsed = AdminIssueGiftCardSchema.parse({ ...fields, expiresAt: '2028-04-24' });
    assert.equal(parsed.expiresAt.toISOString(), '2028-04-24T18:29:59.999Z');
    assert.equal(AdminIssueGiftCardSchema.safeParse({ ...fields, expiresAt: '2028-04-31' }).success, false);
    assert.equal('expiresAt' in PurchaseGiftCardSchema.parse({ ...fields, expiresAt: null }), false);
    assert.equal(ExtendGiftCardExpirySchema.safeParse({ expiresAt: null, reason: 'Support' }).success, false);
  });

  it('rejects an earlier date and the current expiry day before updating the locked card', async () => {
    stubTransaction();
    const dayFromNow = (days: number) => istDateString(new Date(Date.now() + days * DAY));
    const expiryDay = dayFromNow(2);
    const { row, updates } = card({ expiresAt: new Date(`${expiryDay}T09:00:00+05:30`) });
    mock.method(GiftCard, 'findByPk', async () => row as never);
    mock.method(AuditLog, 'create', async () => ({}) as never);

    for (const day of [dayFromNow(1), expiryDay]) {
      await assert.rejects(
        giftCardsAdminService.extendExpiry('admin1', 'gc1', new Date(`${day}T23:59:59.999+05:30`), 'Support'),
        (error: unknown) => error instanceof ValidationError &&
          error.validationDetails.fieldErrors.expiresAt?.[0] === 'New expiry date must be after the current expiry date',
      );
    }
    assert.deepEqual(updates, []);

    const newExpiry = new Date(`${dayFromNow(3)}T23:59:59.999+05:30`);
    const saved = await giftCardsAdminService.extendExpiry('admin1', 'gc1', newExpiry, 'Support');
    assert.equal(saved.expiresAt, newExpiry);
  });

  it('keeps a perpetual card active and refuses to give it an expiry through an extension', async () => {
    stubTransaction();
    const { row, updates } = card({ expiresAt: null });
    mock.method(GiftCard, 'findByPk', async () => row as never);
    assert.equal(effectiveGiftCardStatus(row as never), 'ACTIVE');
    await assert.rejects(giftCardsAdminService.extendExpiry('admin1', 'gc1', new Date(Date.now() + DAY), 'Support'),
      /has no expiry date to extend/);
    assert.deepEqual(updates, []);
  });
});

describe('resending a gift card', () => {
  afterEach(() => mock.restoreAll());

  it("refuses someone else's card as not found", async () => {
    const { row } = card({ purchaserId: 'someone-else' });
    mock.method(GiftCard, 'findByPk', async () => row as never);
    await assert.rejects(giftCardAccountsService.resend('buyer', 'gc1'), { statusCode: 404 });
  });

  it('refuses a card that can no longer be redeemed', async () => {
    const { row } = card({ status: GIFT_CARD_STATUS.REDEEMED });
    mock.method(GiftCard, 'findByPk', async () => row as never);
    await assert.rejects(giftCardAccountsService.resend('buyer', 'gc1'), { statusCode: 409 });
  });
});

describe('complimentary admin gift card issuance', () => {
  afterEach(() => mock.restoreAll());

  it('creates an ACTIVE unpaid ADMIN_ISSUED card and writes an audit log', async () => {
    stubTransaction();
    mock.method(settingsService, 'getPlatformSettings', async () => ({
      giftCardMinAmountInr: 100,
      giftCardMaxAmountInr: 10000,
      giftCardValidityDays: 365,
    }) as never);
    mock.method(GiftCard, 'findOne', async () => null);
    let createdPayload: Record<string, unknown> | undefined;
    mock.method(GiftCard, 'create', async (values: Record<string, unknown>) => {
      createdPayload = values;
      return { id: 'gc-admin-1', createdAt: new Date(), ...values } as never;
    });
    const audits: Array<Record<string, unknown>> = [];
    mock.method(AuditLog, 'create', async (values: Record<string, unknown>) => {
      audits.push(values);
      return values as never;
    });
    mock.method(notificationsService, 'enqueue', async () => ({ id: 'notif-1' }) as never);

    const view = await giftCardsAdminService.issue('admin1', {
      amount: 500,
      recipientEmail: 'vip@example.com',
      reason: 'VIP reward',
      expiresAt: new Date(Date.now() + 30 * DAY),
    });

    assert.equal(view.status, 'ACTIVE');
    assert.equal(view.issuanceSource, 'ADMIN_ISSUED');
    assert.equal(view.paid, false);
    assert.equal(createdPayload?.paidAt, null);
    assert.equal(createdPayload?.issueReason, 'VIP reward');
    assert.equal(audits[0]?.action, 'GIFT_CARD_ISSUED_BY_ADMIN');
  });

  it('allows extendExpiry on ADMIN_ISSUED cards but blocks cancel with refund', async () => {
    stubTransaction();
    const { row } = card({
      paidAt: null,
      issuanceSource: 'ADMIN_ISSUED',
      razorpayPaymentId: null,
    });
    mock.method(GiftCard, 'findByPk', async () => row as never);
    mock.method(AuditLog, 'create', async () => ({}) as never);

    await assert.rejects(
      giftCardsAdminService.cancel('admin1', 'gc1', 'Test', true),
      (err: unknown) => err instanceof ValidationError,
    );

    const nextExpiry = new Date(Date.now() + 30 * DAY);
    const extended = await giftCardsAdminService.extendExpiry('admin1', 'gc1', nextExpiry, 'Support goodwill');
    assert.equal(extended.expiresAt, nextExpiry);
  });
});
