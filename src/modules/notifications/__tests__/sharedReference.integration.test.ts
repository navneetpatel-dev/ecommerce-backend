import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { NotificationLog } from '@database/models/notificationLog.model';
import { User } from '@database/models/user.model';
import { SKIP_ON_DEV_DB, createActor, unique, type Actor } from '../../../testHelpers/catalogFixtures';
import { ROLES } from '@core/constants/statuses';
import { deliverNotification } from '../deliverEmail';
import { sweepStaleEmails } from '../emailRecovery';
import { enqueueNotification } from '../notificationDelivery';

/** A domain the sender does not refuse as reserved; the fake sender means nothing is mailed. */
const address = () => `fx-${unique()}@fixture-mail.dev`;

/** Restock, price-drop and reviewer alerts give every recipient the same type and reference. */
describe('one alert shared by several recipients', { skip: SKIP_ON_DEV_DB }, () => {
  let shoppers: Actor[] = [];
  before(async () => {
    shoppers = await Promise.all([1, 2, 3].map(() => createActor(ROLES.CUSTOMER)));
    for (const shopper of shoppers) await User.update({ email: address(), emailMarketingConsent: true }, { where: { id: shopper.id } });
  });

  const sends = new Map<string, number>();
  const deliver = (logId: string) =>
    deliverNotification(
      { notificationLogId: logId },
      { send: async (mail) => (sends.set(mail.to, (sends.get(mail.to) ?? 0) + 1), { messageId: `fake-${unique()}` }) },
    );

  it('marks every recipient sent, and the recovery sweep mails nobody again', async () => {
    const referenceId = `product-${unique()}:2026-11-29`;
    const ids: string[] = [];
    for (const shopper of shoppers) {
      const log = await enqueueNotification({
        userId: shopper.id, type: 'BACK_IN_STOCK', referenceType: 'Product', referenceId,
        templateData: { productName: 'Kettle' }, urgency: 'transactional',
      });
      ids.push(log!.id);
    }
    const guest = await enqueueNotification({
      to: { email: address() }, type: 'BACK_IN_STOCK', referenceType: 'Product', referenceId,
      templateData: { productName: 'Kettle' }, urgency: 'transactional',
    });
    ids.push(guest!.id);

    for (const id of ids) await deliver(id);
    const rows = await NotificationLog.findAll({ where: { id: ids } });
    assert.deepEqual(rows.map((row) => row.status), ['SENT', 'SENT', 'SENT', 'SENT']);

    await sweepStaleEmails(new Date(Date.now() + 5 * 60_000));
    const after = await NotificationLog.findAll({ where: { id: ids } });
    assert.deepEqual(after.map((row) => [row.status, row.attempts]), ids.map(() => ['SENT', 0]));
    assert.deepEqual([...sends.values()], [1, 1, 1, 1]);
  });

  it('never mails again an email whose outcome could not be recorded', async () => {
    const log = await enqueueNotification({
      userId: shoppers[0]!.id, type: 'BACK_IN_STOCK', referenceType: 'Product', referenceId: `product-${unique()}`, urgency: 'transactional',
    });
    await log!.update({ sendingAt: new Date() });
    await sweepStaleEmails(new Date(Date.now() + 5 * 60_000));
    await log!.reload();
    assert.deepEqual([log!.status, log!.attempts], ['PENDING', 0], 'a send that may still be running is left alone');
    await sweepStaleEmails(new Date(Date.now() + 20 * 60_000));
    await log!.reload();
    assert.deepEqual([log!.status, log!.errorCategory, log!.attempts], ['FAILED', 'UNCERTAIN', 0]);
  });

  it('still keeps one sent row per recipient and reference', async () => {
    const [shopper] = shoppers;
    const fields = {
      userId: shopper!.id, type: 'BACK_IN_STOCK' as const, referenceType: 'Product', referenceId: `product-${unique()}`,
      status: 'SENT' as const, providerMessageId: null, error: null, sentAt: new Date(), createdBy: null, updatedBy: null, deletedBy: null, recipientEmail: null, payload: null,
    };
    await NotificationLog.create(fields);
    await assert.rejects(NotificationLog.create(fields), { name: 'SequelizeUniqueConstraintError' });
    const guestFields = { ...fields, userId: null, recipientEmail: address() };
    await NotificationLog.create(guestFields);
    await assert.rejects(NotificationLog.create(guestFields), { name: 'SequelizeUniqueConstraintError' });
  });
});
