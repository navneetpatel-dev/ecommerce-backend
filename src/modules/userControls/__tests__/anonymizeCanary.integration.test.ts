import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
const REASON = 'Canary test: erasing a customer on request';

/** Every text or JSON column in the database, as table and column. */
async function textColumns(): Promise<Array<{ t: string; c: string }>> {
  return rows<{ t: string; c: string }>(
    `SELECT table_name AS t, column_name AS c FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type IN ('character varying', 'text', 'jsonb', 'json') AND table_name NOT IN ('SequelizeMeta')`,
  );
}

describe('anonymizing a customer: no personal detail is left anywhere', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  it('a unique email, name, phone and address, planted across the tables that hold them, are all gone afterwards', async () => {
    const victim = await world.createActor('CUSTOMER');
    const tag = randomUUID().slice(0, 8);
    const canary = { email: `canary-${tag}@example.test`, name: `Canary Person ${tag}`, phone: `+9190${tag.replace(/\D/g, '1').padEnd(8, '1').slice(0, 8)}`, street: `Canary Street ${tag}` };
    await rows(`UPDATE users SET email = :email, name = :name, phone = :phone WHERE id = :id`, { id: victim.id, ...canary });
    const [address] = await rows<{ id: string }>(
      `INSERT INTO addresses (id, "userId", line1, city, state, country, pincode, "isDefault", "recipientName", "recipientPhone", "createdAt", "updatedAt")
       VALUES (gen_random_uuid(), :id, :street, 'Pune', 'Maharashtra', 'India', '411001', false, :name, :phone, now(), now()) RETURNING id`,
      { id: victim.id, ...canary },
    );
    assert.ok(address);
    await rows(`INSERT INTO newsletter_subscribers (id, email, "createdAt", "updatedAt") VALUES (gen_random_uuid(), :email, now(), now()) RETURNING id`, canary);
    await rows(`INSERT INTO email_suppressions (id, email, reason, "expiresAt", "createdAt", "updatedAt") VALUES (gen_random_uuid(), :email, 'bounced', now() + interval '10 days', now(), now()) RETURNING id`, canary);
    await rows(`INSERT INTO contact_messages (id, "userId", name, email, topic, subject, message, reference, "createdAt", "updatedAt") VALUES (gen_random_uuid(), :id, :name, :email, 'x', 'help', 'hello', :ref, now(), now()) RETURNING id`, { id: victim.id, ref: `C-${tag}`, ...canary });
    await rows(`INSERT INTO notification_logs (id, "userId", type, "referenceType", "referenceId", channel, status, "recipientEmail", payload, "createdAt", "updatedAt") VALUES (gen_random_uuid(), :id, 'ADMIN_MESSAGE', 'User', :id, 'EMAIL', 'SENT', :email, CAST(:payload AS jsonb), now(), now()) RETURNING id`, { id: victim.id, email: canary.email, payload: JSON.stringify({ to: canary.email, name: canary.name }) });
    await rows(`INSERT INTO user_devices (id, "userId", fingerprint, "userAgent", "ipAddress", "lastSeenAt", "createdAt", "updatedAt") VALUES (gen_random_uuid(), :id, :fp, 'agent', '10.0.0.1', now(), now(), now()) RETURNING id`, { id: victim.id, fp: `fp-${tag}` });
    await rows(`INSERT INTO audit_logs (id, "actorId", action, "entityType", "entityId", metadata, "createdAt", "updatedAt") VALUES (gen_random_uuid(), :actor, 'SOMETHING_ABOUT_USER', 'User', :id, CAST(:meta AS jsonb), now(), now()) RETURNING id`, { actor: world.admin.id, id: victim.id, meta: JSON.stringify({ userId: victim.id, email: canary.email, note: `Spoke to ${canary.name} at ${canary.email}`, before: { name: canary.name, phone: canary.phone } }) });
    await rows(`INSERT INTO admin_notes (id, "entityType", "entityId", body, pinned, "authorId", "createdAt", "updatedAt") VALUES (gen_random_uuid(), 'USER', :id, :body, false, :actor, now(), now()) RETURNING id`, { id: victim.id, actor: world.admin.id, body: `Call ${canary.name}` });

    world.expectStatus(await world.call('POST', `/users/${victim.id}/anonymize`, world.admin, { confirmEmail: canary.email, reason: REASON }), 200, 'anonymize');

    const offenders: string[] = [];
    for (const { t, c } of await textColumns()) {
      for (const [label, value] of Object.entries(canary)) {
        // The one place the address may still be: the goodbye email waiting to be sent. The mail worker clears it on sending.
        const waiting = t === 'notification_logs' ? ` AND NOT (type = 'USER_ANONYMIZED' AND status = 'PENDING')` : '';
        const hits = await rows(`SELECT 1 FROM "${t}" WHERE "${c}"::text ILIKE :v${waiting} LIMIT 1`, { v: `%${value}%` });
        if (hits.length) offenders.push(`${t}.${c} still holds the ${label}`);
      }
    }
    assert.deepEqual(offenders, []);
    const goodbye = await rows<{ recipientEmail: string | null }>(`SELECT "recipientEmail" FROM notification_logs WHERE type = 'USER_ANONYMIZED' AND "referenceId" = :id`, { id: victim.id });
    assert.equal(goodbye.length, 1, 'one goodbye email is queued');
    assert.equal(goodbye[0]!.recipientEmail, canary.email, 'to the address they had');
    const [user] = await rows<{ name: string; anonymizedAt: Date | null }>('SELECT name, "anonymizedAt" FROM users WHERE id = :id', { id: victim.id });
    assert.equal(user!.name, 'Deleted User');
    assert.ok(user!.anonymizedAt);
    assert.equal((await rows(`SELECT 1 FROM addresses WHERE "userId" = :id AND line1 <> 'Removed'`, { id: victim.id })).length, 0);
    assert.equal((await rows(`SELECT 1 FROM user_devices WHERE "userId" = :id`, { id: victim.id })).length, 0);
    assert.equal((await rows(`SELECT 1 FROM admin_notes WHERE "entityId" = :id`, { id: victim.id })).length, 0);
  });
});
