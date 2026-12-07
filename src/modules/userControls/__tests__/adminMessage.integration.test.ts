import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
const MESSAGE = { subject: 'About your late shipments', message: 'Please ship pending orders within two days, or we will pause new orders.' };

describe('messaging a customer or a store owner', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  it('keeps messaging to platform admins, and refuses bad messages', async () => {
    for (const path of [`/users/${world.customer.id}/message`, `/vendors/${world.a.id}/message`]) {
      assert.equal((await world.call('POST', path, null, MESSAGE)).status, 401);
      assert.equal((await world.call('POST', path, world.customer, MESSAGE)).status, 403);
      assert.equal((await world.call('POST', path, world.a.owner, MESSAGE)).status, 403);
      for (const body of [{}, { subject: 'Hi', message: MESSAGE.message }, { subject: MESSAGE.subject, message: 'short' }, { ...MESSAGE, extra: 1 }, { subject: 'x'.repeat(121), message: MESSAGE.message }, { subject: MESSAGE.subject, message: 'x'.repeat(2001) }]) {
        assert.equal((await world.call('POST', path, world.admin, body)).status, 422, `${path} ${JSON.stringify(body).slice(0, 60)}`);
      }
    }
    assert.equal((await world.call('POST', `/users/${randomUUID()}/message`, world.admin, MESSAGE)).status, 404);
    assert.equal((await world.call('POST', `/vendors/${randomUUID()}/message`, world.admin, MESSAGE)).status, 404);
    assert.equal((await world.call('POST', '/users/nope/message', world.admin, MESSAGE)).status, 422);
  });

  it('queues an email to the person, and audits that it was sent, but neither the subject nor the text', async () => {
    world.expectStatus(await world.call('POST', `/users/${world.customer.id}/message`, world.admin, MESSAGE), 200, 'message user');
    const sentToUser = await rows<{ payload: unknown }>(
      `SELECT payload FROM notification_logs WHERE "userId" = :id AND type = 'ADMIN_MESSAGE'`,
      { id: world.customer.id },
    );
    assert.equal(sentToUser.length, 1);
    assert.ok(JSON.stringify(sentToUser[0]!.payload).includes(MESSAGE.subject), 'the email carries the admin\'s subject');

    world.expectStatus(await world.call('POST', `/vendors/${world.a.id}/message`, world.admin, MESSAGE), 200, 'message vendor');
    const sentToOwner = await rows(`SELECT 1 FROM notification_logs WHERE "userId" = :id AND type = 'ADMIN_MESSAGE'`, { id: world.a.owner.id });
    assert.equal(sentToOwner.length, 1, 'the store owner receives it');

    const audit = await rows<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_logs WHERE action = 'ADMIN_MESSAGE_SENT' AND "entityId" IN (:user, :vendor)`,
      { user: world.customer.id, vendor: world.a.id },
    );
    assert.equal(audit.length, 2);
    assert.ok(audit.every((row) => row.metadata.subjectLength === MESSAGE.subject.length && row.metadata.notificationId && !JSON.stringify(row.metadata).includes('two days') && !JSON.stringify(row.metadata).includes(MESSAGE.subject)));
  });
});
