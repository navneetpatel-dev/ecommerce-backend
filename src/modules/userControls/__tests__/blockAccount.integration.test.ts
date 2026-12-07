import assert from 'node:assert/strict';
import bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { expireTimedBlocks } from '../../../jobs/adminExpiry.job';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
const PASSWORD = 'Block-Passw0rd!';
const REASON = 'Repeated chargebacks this month';
const day = 24 * 60 * 60 * 1000;

describe('blocking an account', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  async function freshCustomer() {
    const user = await world.createActor('CUSTOMER');
    await rows('UPDATE users SET "passwordHash" = :hash, "emailVerified" = true WHERE id = :id RETURNING id', {
      hash: await bcrypt.hash(PASSWORD, 4),
      id: user.id,
    });
    return user;
  }
  const signIn = (email: string, password = PASSWORD) => world.call('POST', '/auth/login', null, { email, password });
  const block = (id: string, body: Record<string, unknown> = { status: 'BLOCKED', reason: REASON }) =>
    world.call('PATCH', `/users/${id}/status`, world.admin, body);
  const userRow = async (id: string) => (await rows('SELECT * FROM users WHERE id = :id', { id }))[0]!;

  it('needs a real reason, a sensible end date, and nothing extra', async () => {
    const user = await freshCustomer();
    const refused: Array<Record<string, unknown>> = [
      { status: 'BLOCKED' },
      { status: 'BLOCKED', reason: 'short' },
      { status: 'BLOCKED', reason: 'x'.repeat(501) },
      { status: 'BLOCKED', reason: REASON, blockedUntil: new Date(Date.now() - day).toISOString() },
      { status: 'BLOCKED', reason: REASON, blockedUntil: new Date(Date.now() + 400 * day).toISOString() },
      { status: 'BLOCKED', reason: REASON, blockedUntil: 'tomorrow-ish' },
      { status: 'BLOCKED', reason: REASON, role: 'SUPER_ADMIN' },
      { status: 'ACTIVE', reason: 'not on an unblock' },
      { status: 'SUSPENDED', reason: REASON },
    ];
    for (const body of refused) assert.equal((await block(user.id, body)).status, 422, JSON.stringify(body));
    assert.equal((await userRow(user.id)).status, 'ACTIVE', 'a refused block changes nothing');
  });

  it('refuses everyone but a platform admin, and bad targets', async () => {
    const user = await freshCustomer();
    const body = { status: 'BLOCKED', reason: REASON };
    assert.equal((await world.call('PATCH', `/users/${user.id}/status`, null, body)).status, 401);
    assert.equal((await world.call('PATCH', `/users/${user.id}/status`, world.customer, body)).status, 403);
    assert.equal((await world.call('PATCH', `/users/${user.id}/status`, world.a.owner, body)).status, 403);
    assert.equal((await block(randomUUID())).status, 404);
    assert.equal((await block(world.admin.id)).status, 403, 'not your own account');
    assert.equal((await userRow(user.id)).status, 'ACTIVE');
  });

  it('blocks with reason, cuts the session, tells only the right password why, and unblocks cleanly', async () => {
    const user = await freshCustomer();
    const before = await signIn(user.email);
    assert.equal(before.status, 200, before.text);
    const oldToken = before.data.accessToken as string;
    assert.equal((await world.call('GET', '/auth/me', { ...user, token: oldToken })).status, 200);

    const until = new Date(Date.now() + 7 * day);
    const blocked = world.expectStatus(await block(user.id, { status: 'BLOCKED', reason: `  ${REASON}  `, blockedUntil: until.toISOString() }), 200, 'block');
    assert.equal(blocked.data.status, 'BLOCKED');
    const saved = await userRow(user.id);
    assert.equal(saved.blockedReason, REASON);
    assert.equal(saved.blockedBy, world.admin.id);
    assert.ok(saved.blockedAt);
    assert.equal(new Date(saved.blockedUntil).getTime(), until.getTime());

    assert.equal((await world.call('GET', '/auth/me', { ...user, token: oldToken })).status, 401, 'the old token dies at once');
    assert.equal((await block(user.id)).status, 409, 'blocking twice is refused');

    const right = await signIn(user.email);
    assert.equal(right.status, 403, right.text);
    assert.equal(right.error.code, 'ACCOUNT_BLOCKED');
    assert.ok(right.error.message.includes(REASON), right.error.message);
    assert.match(right.error.message, /restored automatically on/i);
    const wrong = await signIn(user.email, 'Wrong-Passw0rd!');
    assert.equal(wrong.error.code, 'INVALID_CREDENTIALS', 'a wrong password learns nothing');
    assert.ok(!wrong.text.includes('chargebacks'));

    const audit = await rows<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_logs WHERE "entityId" = :id AND action = 'USER_STATUS_UPDATED' ORDER BY "createdAt"`,
      { id: user.id },
    );
    assert.equal(audit[0]!.metadata.reason, REASON);
    assert.equal(audit[0]!.metadata.userId, user.id);

    world.expectStatus(await block(user.id, { status: 'ACTIVE' }), 200, 'unblock');
    const cleared = await userRow(user.id);
    assert.deepEqual([cleared.status, cleared.blockedReason, cleared.blockedAt, cleared.blockedUntil, cleared.blockedBy], ['ACTIVE', null, null, null, null]);
    assert.equal((await block(user.id, { status: 'ACTIVE' })).status, 409, 'unblocking an active account is refused');
    assert.equal((await signIn(user.email)).status, 200);
  });

  it('lets a timed block end by itself, on sign-in and in the background', async () => {
    const lazy = await freshCustomer();
    world.expectStatus(await block(lazy.id), 200, 'block');
    await rows(`UPDATE users SET "blockedUntil" = now() - interval '1 minute' WHERE id = :id RETURNING id`, { id: lazy.id });
    assert.equal((await signIn(lazy.email)).status, 200, 'signing in after the end date works');
    assert.equal((await userRow(lazy.id)).status, 'ACTIVE');
    assert.equal((await userRow(lazy.id)).blockedReason, null);

    const swept = await freshCustomer();
    world.expectStatus(await block(swept.id), 200, 'block');
    await rows(`UPDATE users SET "blockedUntil" = now() - interval '1 minute' WHERE id = :id RETURNING id`, { id: swept.id });
    assert.ok((await expireTimedBlocks()) >= 1);
    assert.equal((await userRow(swept.id)).status, 'ACTIVE');
    const audit = await rows(`SELECT 1 FROM audit_logs WHERE "entityId" = :id AND action = 'USER_BLOCK_EXPIRED'`, { id: swept.id });
    assert.equal(audit.length, 1);
    assert.equal(await expireTimedBlocks().then((count) => count >= 0), true, 'running again is harmless');
  });

  it('keeps a block with no end date until an admin lifts it', async () => {
    const user = await freshCustomer();
    world.expectStatus(await block(user.id), 200, 'block');
    await expireTimedBlocks();
    assert.equal((await userRow(user.id)).status, 'BLOCKED');
    assert.equal((await signIn(user.email)).error.code, 'ACCOUNT_BLOCKED');
  });
});
