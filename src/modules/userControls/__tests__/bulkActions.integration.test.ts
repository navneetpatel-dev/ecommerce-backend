import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { User, Vendor } from '@database/models';
import { MAX_TAGS_PER_ENTITY } from '@modules/adminTags/adminTags.dto';
import { inAppNotificationsService } from '@modules/notifications/inAppNotifications.service';
import { rows, SKIP_ON_DEV_DB, startCatalogWorld, unique, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

const reason = 'Reviewed by the platform support team';
let world: CatalogWorld;

describe('Users and Vendors bulk actions', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => { world = await startCatalogWorld(); });
  after(async () => { await world?.close(); });

  for (const module of ['users', 'vendors'] as const) {
    const vendors = module === 'vendors';
    const fixtures = async () => {
      const admin = await world.createActor('SUPER_ADMIN');
      const targets = vendors
        ? [await world.createVendor(), await world.createVendor()]
        : [await world.createActor('CUSTOMER'), await world.createActor('CUSTOMER')];
      const ids = targets.map(({ id }) => id);
      const recipients = targets.map((target) => 'owner' in target ? target.owner.id : target.id);
      const path = '/' + module + '/bulk';
      const call = (selected: string[], change: object, actor = admin) => world.call('POST', path, actor, { ids: selected, change });
      const run = async (selected: string[], change: object, expected: boolean[]) => {
        const reply = world.expectStatus(await call(selected, change), 200, module + ' bulk action');
        assert.deepEqual(reply.data.map(({ ok }: { ok: boolean }) => ok), expected);
        return reply.data;
      };
      return { ids, recipients, call, run, path };
    };

    it(module + ' adds and removes tags for one and many records, including concurrent edits and limits', async () => {
      const { ids, call, run, path } = await fixtures();
      const tag = 'test-' + unique();
      const missing = randomUUID();
      const add = (value = tag) => ({ action: 'TAG_ADD', tag: value });
      const remove = (value = tag) => ({ action: 'TAG_REMOVE', tag: value });
      assert.equal((await world.call('POST', path, null, { ids, change: add() })).status, 401);
      assert.equal((await call(ids, add(), world.customer)).status, 403);
      for (const selected of [[], ['invalid'], Array.from({ length: 101 }, () => randomUUID())]) {
        assert.equal((await call(selected, add())).status, 422);
      }
      const atLimit = [ids[0]!, ...Array.from({ length: 99 }, () => randomUUID())];
      await run(atLimit, add(), [true, ...Array(99).fill(false)]);
      await run([ids[0]!, ids[1]!, ids[0]!, missing], add(), [true, true, false]);
      assert.equal((await call(ids, add('bad!'))).status, 422);
      assert.equal((await call(ids, remove('-bad'))).status, 422);
      const queryTags = () => rows<{ tag: string }>('SELECT tag FROM admin_entity_tags WHERE "entityId" = :id', { id: ids[0] });
      const concurrentTags = Array.from({ length: MAX_TAGS_PER_ENTITY - 1 }, (_, i) => `tag-${i}`);
      const changes = await Promise.all(concurrentTags.map((value) => call([ids[0]!], add(value))));
      assert.ok(changes.every((response) => response.status === 200 && response.data[0].ok));
      assert.deepEqual((await queryTags()).map(({ tag }) => tag).sort(), [tag, ...concurrentTags].sort());
      await run([ids[0]!], add('one-too-many'), [false]);
      await run([ids[0]!], remove(concurrentTags[0]), [true]);
      const [deleted, added] = await Promise.all([
        call([ids[0]!], remove(concurrentTags[1])),
        call([ids[0]!], add('kept')),
      ]);
      assert.ok(deleted.data[0].ok && added.data[0].ok);
      const tags = (await queryTags()).map((item) => item.tag);
      assert.ok(tags.includes('kept') && !tags.includes(concurrentTags[1]!));
      await run([ids[0]!], remove(), [true]);
      await run(ids, remove(), [true, true]);
      assert.equal((await rows('SELECT 1 FROM admin_entity_tags WHERE tag = :tag', { tag })).length, 0);
    });

    it(module + ' sends for one and many, rolls back a failed channel and safely replays the same attempt', async (t) => {
      const { ids, recipients, call, run } = await fixtures();
      const operationId = randomUUID();
      const message = { action: 'MESSAGE', operationId, subject: 'Test message', message: 'Updates are available for this account.', channels: ['EMAIL', 'IN_APP'] };
      assert.equal((await call(ids, { ...message, subject: ' ' })).status, 422);
      const original = inAppNotificationsService.bulkCreate.bind(inAppNotificationsService);
      const originalRecipient = recipients[0];
      const interrupted = t.mock.method(inAppNotificationsService, 'bulkCreate', async (...args: Parameters<typeof original>) => {
        if (args[0][0]?.userId === originalRecipient) throw new Error('Simulated in-app write failure');
        return original(...args);
      });
      await run([...ids, randomUUID()], message, [false, true, false]);
      interrupted.mock.restore();
      const count = async (table: 'notification_logs' | 'in_app_notifications', column: 'type' | 'category', id: string) =>
        (await rows(`SELECT 1 FROM ${table} WHERE "userId" = :id AND ${column} = 'ADMIN_MESSAGE'`, { id })).length;
      assert.equal(await count('notification_logs', 'type', recipients[0]!), 0);
      assert.equal(await count('in_app_notifications', 'category', recipients[0]!), 0);
      const retries = await Promise.all([call([ids[0]!], message), call(ids, message)]);
      assert.equal(retries[0]?.status, 200);
      assert.equal(retries[1]?.status, 200);
      assert.ok(retries.flatMap((reply) => reply.data).every((item) => item.ok));
      const conflict = await run([ids[0]!], { ...message, subject: 'Different message' }, [false]);
      assert.match(conflict[0].error, /different details/);
      for (const recipient of recipients) {
        assert.equal(await count('notification_logs', 'type', recipient), 1);
        assert.equal(await count('in_app_notifications', 'category', recipient), 1);
      }
      assert.equal((await rows('SELECT 1 FROM audit_logs WHERE "entityId" IN (:ids) AND action = :action', { ids, action: 'ADMIN_MESSAGE_SENT' })).length, 2);

      if (vendors) {
        const ownerless = await world.createVendor();
        await User.update({ vendorId: null }, { where: { id: ownerless.owner.id } });
        const result = await run([ownerless.id], message, [false]);
        assert.match(result[0].error, /no owner login/);
      }
    });

    it(module + ' changes and restores status for one and many, checks dates and serializes duplicate vendor suspensions', async () => {
      const { ids, call, run } = await fixtures();
      const stop = vendors ? 'SUSPENDED' : 'BLOCKED';
      const restore = vendors ? 'APPROVED' : 'ACTIVE';
      const dateField = vendors ? 'suspendedUntil' : 'blockedUntil';
      const status = { action: 'STATUS', status: stop, reason };
      const lift = { action: 'STATUS', status: restore };
      const day = 86_400_000;
      const dateAt = (days: number) => new Date(Date.now() + days * day).toISOString();
      const tomorrow = dateAt(1);
      assert.equal((await call(ids, { action: 'STATUS', status: stop })).status, 422);
      for (const end of [dateAt(-1), dateAt(367), 'invalid']) {
        assert.equal((await call(ids, { ...status, [dateField]: end })).status, 422);
      }
      await run([ids[0]!], { ...status, [dateField]: tomorrow }, [true]);
      const query = () => rows(`SELECT status, "${dateField}" AS until FROM ${module} WHERE id IN (:ids)`, { ids });
      assert.equal(new Date((await query()).find(({ status }) => status === stop)?.until).toISOString(), tomorrow);
      await run(ids, status, [false, true]);
      await run([ids[0]!], lift, [true]);
      await run(ids, lift, [false, true]);
      assert.ok((await query()).every((item) => item.status === restore && item.until === null));
      await run(ids, status, [true, true]);
      await run(ids, lift, [true, true]);

      if (vendors) {
        const [vendorId] = ids as [string, string];
        const attempts = await Promise.all([
          call([vendorId], { ...status, reason: reason + ' first' }),
          call([vendorId], { ...status, reason: reason + ' second' }),
        ]);
        assert.ok(attempts.every((reply) => reply.status === 200));
        assert.equal(attempts.filter((reply) => reply.data[0].ok).length, 1);
        const lot = await rows('SELECT metadata FROM audit_logs WHERE "entityId" = :id AND action = :action ORDER BY "createdAt"', {
          id: vendorId, action: 'VENDOR_SUSPEND',
        });
        assert.equal(lot.length, 3, 'two earlier suspensions and one concurrent winner');
        assert.equal((await Vendor.findByPk(vendorId))?.suspensionReason, lot.at(-1)?.metadata.reason);
      }
    });
  }
});
