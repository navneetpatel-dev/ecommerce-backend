import assert from 'node:assert/strict';
import { afterEach, before, describe, it, mock } from 'node:test';
import { randomUUID } from 'node:crypto';
import { sequelize, User, Role, NotificationLog, Coupon } from '@database/models';
import { issueWelcomeCoupon } from '../events/accountEvents';
import { stageCreationIntent, type CreationMailAction } from '../creationIntents';
import { prepareCreationIntent } from '../prepareCreationIntent';
import { deliverNotification } from '../deliverEmail';
import { settingsService } from '@modules/settings/settings.service';
import { SKIP_ON_DEV_DB } from '../../../testHelpers/catalogFixtures';
let role: Role;
async function fixture(action: CreationMailAction = 'setup', fields: Record<string, unknown> = {}) {
  const user = await User.create({
    name: 'Delivery fixture',
    email: `delivery-${randomUUID()}@creation-fixture-mail.dev`,
    roleId: role.id,
    status: 'ACTIVE',
    emailVerified: false,
    ...fields,
  } as never);
  const intent = await sequelize.transaction((t) => stageCreationIntent(user, action, t));
  const log = (await NotificationLog.findByPk(intent.id))!;
  return { user, log };
}
describe('durable creation mail against PostgreSQL', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    [role] = await Role.findOrCreate({ where: { name: 'CUSTOMER' } });
  });
  afterEach(() => mock.restoreAll());
  it('queue outage leaves an intent committed without any raw credential URL', async () => {
    const { log } = await fixture();
    assert.equal(log.status, 'PENDING');
    assert.ok(log.payload?.creationIntent);
    assert.equal(JSON.stringify(log.payload).includes('token='), false);
  });
  it('worker retries retain the same signed URL and original expiry', async () => {
    const { log } = await fixture();
    const now = Date.now();
    const clock = mock.method(Date, 'now', () => now);
    const first = await prepareCreationIntent(log.id);
    clock.mock.mockImplementation(() => now + 1000);
    const second = await prepareCreationIntent(log.id);
    assert.ok(first?.actionUrl);
    assert.equal(first.actionUrl, second?.actionUrl);
    await log.reload();
    assert.equal(JSON.stringify(log.payload).includes('token='), false);
  });
  it('a revoked or superseded intent cannot send', async () => {
    const { user, log } = await fixture();
    await user.update({ credentialVersion: 1 });
    assert.equal(await prepareCreationIntent(log.id), null);
    await log.reload();
    assert.equal(log.errorCategory, 'SUPERSEDED');
  });
  it('expired pending and previously issued setup messages require a fresh request', async () => {
    for (const patch of [{ requestedAt: Date.now() - 25 * 60 * 60 * 1000 }, { issuedAt: Math.floor(Date.now() / 1000) - 901 }]) {
      const { log } = await fixture();
      await log.update({ payload: { ...log.payload, creationIntent: { ...(log.payload!.creationIntent as object), ...patch } } });
      assert.equal(await prepareCreationIntent(log.id), null);
      await log.reload();
      assert.equal(log.errorCategory, 'EXPIRED');
    }
  });
  it('verification uses its longer validity instead of the password-reset TTL', async () => {
    const { log } = await fixture('verification');
    await log.update({
      payload: {
        ...log.payload,
        creationIntent: { ...(log.payload!.creationIntent as object), issuedAt: Math.floor(Date.now() / 1000) - 3600 },
      },
    });
    assert.ok((await prepareCreationIntent(log.id))?.actionUrl);
  });
  it('legacy queued credential links are retired instead of mailing invalid links', async () => {
    const { log } = await fixture();
    await log.update({ payload: { templateData: { actionUrl: 'https://example.invalid/reset-password?token=legacy' } } });
    assert.equal(await prepareCreationIntent(log.id), null);
    await log.reload();
    assert.equal(log.errorCategory, 'SUPERSEDED');
  });
  it('temporary SMTP failure is visible and a retry can finish once', async () => {
    mock.method(settingsService, 'getPlatformSettings', async () => ({ supportEmail: 'support@creation-fixture-mail.dev' }) as never);
    const { log } = await fixture();
    let attempts = 0;
    const send = async () => {
      attempts++;
      if (attempts === 1) throw Object.assign(new Error('Temporary test SMTP failure'), { responseCode: 421 });
      return { messageId: 'test-delivery' };
    };
    await assert.rejects(() => deliverNotification({ notificationLogId: log.id }, { send }));
    await log.reload();
    assert.equal(log.status, 'FAILED');
    assert.equal(log.errorCategory, 'TEMPORARY');
    assert.equal(log.sendingAt, null);
    await deliverNotification({ notificationLogId: log.id }, { send });
    await deliverNotification({ notificationLogId: log.id }, { send });
    await log.reload();
    assert.equal(log.status, 'SENT');
    assert.equal(attempts, 2);
  });
  it('two workers cannot dispatch the same message twice', async () => {
    mock.method(settingsService, 'getPlatformSettings', async () => ({ supportEmail: 'support@creation-fixture-mail.dev' }) as never);
    const { log } = await fixture();
    let sends = 0;
    const send = async () => {
      sends++;
      return { messageId: 'concurrent-test' };
    };
    await Promise.allSettled([
      deliverNotification({ notificationLogId: log.id }, { send }),
      deliverNotification({ notificationLogId: log.id }, { send }),
    ]);
    assert.equal(sends, 1);
    await log.reload();
    assert.equal(log.status, 'SENT');
  });
  it('uncertain in-flight SMTP sends are never retried automatically even after 15 minutes', async () => {
    const { log } = await fixture();
    await log.update({ sendingAt: new Date(Date.now() - 3600_000) });
    let sends = 0;
    await assert.rejects(() =>
      deliverNotification(
        { notificationLogId: log.id },
        {
          send: async () => {
            sends++;
            return { messageId: 'unexpected' };
          },
        },
      ),
    );
    assert.equal(sends, 0);
    await log.reload();
    assert.equal(log.errorCategory, 'UNCERTAIN');
  });
  it('welcome benefits remain one per shopper under concurrent delivery preparation', async () => {
    mock.method(
      settingsService,
      'getPlatformSettings',
      async () =>
        ({
          welcomeOfferEnabled: true,
          welcomeOfferPercent: 10,
          welcomeOfferMaxDiscount: 200,
          welcomeOfferMinOrder: 0,
          welcomeOfferValidDays: 30,
        }) as never,
    );
    const { user, log } = await fixture('welcome', { emailVerified: true });
    assert.equal(log.type, 'WELCOME');
    const [one, two] = await Promise.all([prepareCreationIntent(log.id), prepareCreationIntent(log.id)]);
    assert.ok(one?.couponCode);
    assert.equal(one.couponCode, two?.couponCode);
    assert.equal(await Coupon.count({ where: { 'config.welcomeForUserId': user.id } }), 1);
  });
  it('a retired welcome coupon can never become a second lifetime benefit', async () => {
    mock.method(
      settingsService,
      'getPlatformSettings',
      async () =>
        ({
          welcomeOfferEnabled: true,
          welcomeOfferPercent: 10,
          welcomeOfferMaxDiscount: 200,
          welcomeOfferMinOrder: 0,
          welcomeOfferValidDays: 30,
        }) as never,
    );
    const { user, log } = await fixture('welcome', { emailVerified: true });
    assert.ok((await prepareCreationIntent(log.id))?.couponCode);
    const coupon = (await Coupon.findOne({ where: { 'config.welcomeForUserId': user.id } }))!;
    const fields = coupon.get({ plain: true });
    await coupon.destroy();
    assert.equal(await issueWelcomeCoupon(user.id), null);
    await assert.rejects(() => Coupon.create({ ...fields, id: randomUUID(), code: `DUP-${randomUUID()}` } as never));
    assert.equal(await Coupon.count({ where: { 'config.welcomeForUserId': user.id }, paranoid: false }), 1);
  });
});
