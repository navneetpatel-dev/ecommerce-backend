import assert from 'node:assert/strict';
import bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { ROLES } from '@core/constants/statuses';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type Actor, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
const WHY = 'Support request to protect the account';
const PASSWORD = 'Session-Passw0rd!';

describe('admin session controls', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  async function signedInCustomer() {
    const user = await world.createActor('CUSTOMER');
    await rows('UPDATE users SET "passwordHash" = :hash, "emailVerified" = true WHERE id = :id RETURNING id', { hash: await bcrypt.hash(PASSWORD, 4), id: user.id });
    const login = world.expectStatus(await world.call('POST', '/auth/login', null, { email: user.email, password: PASSWORD }), 200, 'login');
    return { user, session: { ...user, token: login.data.accessToken as string } as Actor };
  }
  const userRow = async (id: string) => (await rows('SELECT * FROM users WHERE id = :id', { id }))[0]!;
  const auditActions = async (id: string, like: string) =>
    (await rows<{ action: string; metadata: Record<string, unknown> }>(`SELECT action, metadata FROM audit_logs WHERE "entityId" = :id AND action LIKE :like ORDER BY "createdAt"`, { id, like })).map((row) => row);

  it('keeps every control away from anyone but a platform admin, and refuses bad input', async () => {
    const target = world.customer.id;
    const calls: Array<[string, string, unknown?]> = [
      ['POST', `/users/${target}/force-logout`, { reason: WHY }],
      ['POST', `/users/${target}/force-password-reset`, { mode: 'REQUIRE_CHANGE', reason: WHY }],
      ['GET', `/users/${target}/sessions`],
      ['DELETE', `/users/${target}/sessions/abc`],
      ['POST', `/vendors/${world.a.id}/force-logout`, { reason: WHY }],
      ['POST', `/auth/impersonate/${target}`, { reason: WHY }],
    ];
    for (const [method, path, body] of calls) {
      assert.equal((await world.call(method, path, null, body)).status, 401, `${method} ${path} without a token`);
      assert.equal((await world.call(method, path, world.customer, body)).status, 403, `${method} ${path} as customer`);
      assert.equal((await world.call(method, path, world.a.owner, body)).status, 403, `${method} ${path} as vendor`);
    }
    const bad: Array<[string, string, unknown, number]> = [
      ['POST', '/users/nope/force-logout', {}, 422],
      ['POST', `/users/${target}/force-logout`, { reason: 'short' }, 422],
      ['POST', `/users/${target}/force-logout`, { extra: 1 }, 422],
      ['POST', `/users/${target}/force-password-reset`, {}, 422],
      ['POST', `/users/${target}/force-password-reset`, { mode: 'DELETE_ALL' }, 422],
      ['POST', `/users/${randomUUID()}/force-logout`, { reason: WHY }, 404],
      ['POST', `/users/${randomUUID()}/force-password-reset`, { mode: 'REQUIRE_CHANGE', reason: WHY }, 404],
      ['GET', `/users/${randomUUID()}/sessions`, undefined, 404],
      ['POST', `/users/${world.admin.id}/force-logout`, { reason: WHY }, 403],
      ['POST', `/vendors/not-a-uuid/force-logout`, {}, 422],
      ['POST', '/auth/impersonate/not-a-uuid', undefined, 422],
    ];
    for (const [method, path, body, status] of bad) {
      assert.equal((await world.call(method, path, world.admin, body)).status, status, `${method} ${path} ${JSON.stringify(body)}`);
    }
    const otherAdmin = await world.createActor(ROLES.SUPER_ADMIN);
    assert.equal((await world.call('POST', `/users/${otherAdmin.id}/force-logout`, world.admin, { reason: WHY })).status, 403, 'not a super admin');
    assert.equal((await world.call('POST', `/users/${otherAdmin.id}/force-password-reset`, world.admin, { mode: 'REQUIRE_CHANGE', reason: WHY })).status, 403);
  });

  it('forces a sign-out: the token dies, the sessions go, and signing in again works', async () => {
    const { user, session } = await signedInCustomer();
    assert.equal((await world.call('GET', '/auth/me', session)).status, 200);
    assert.equal((await rows('SELECT 1 FROM refresh_tokens WHERE "userId" = :id AND "deletedAt" IS NULL', { id: user.id })).length, 1);

    const reply = world.expectStatus(await world.call('POST', `/users/${user.id}/force-logout`, world.admin, { reason: 'Reported a stolen laptop' }), 200, 'force logout');
    assert.equal(reply.data.sessionsEnded, 1);
    assert.equal((await world.call('GET', '/auth/me', session)).status, 401, 'the old token dies at once');
    assert.equal((await rows('SELECT 1 FROM refresh_tokens WHERE "userId" = :id AND "deletedAt" IS NULL', { id: user.id })).length, 0);
    assert.equal((await world.call('POST', '/auth/login', null, { email: user.email, password: PASSWORD })).status, 200);

    const audit = await auditActions(user.id, 'USER_FORCE_LOGOUT');
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.metadata.userId, user.id);
    assert.equal(audit[0]!.metadata.reason, 'Reported a stolen laptop');
  });

  it('forces a password change: the next sign-in is limited to changing it', async () => {
    const { user, session } = await signedInCustomer();
    world.expectStatus(await world.call('POST', `/users/${user.id}/force-password-reset`, world.admin, { mode: 'REQUIRE_CHANGE', reason: WHY }), 200, 'reset');
    assert.equal((await world.call('GET', '/auth/me', session)).status, 401, 'signed out everywhere');
    assert.equal((await userRow(user.id)).mustChangePassword, true);
    const again = world.expectStatus(await world.call('POST', '/auth/login', null, { email: user.email, password: PASSWORD }), 200, 'login');
    assert.equal(again.data.user.mustChangePassword, true);
    const limited = await world.call('GET', '/orders', { ...user, token: again.data.accessToken });
    assert.equal(limited.status, 403);
    assert.equal(limited.error.code, 'PASSWORD_CHANGE_REQUIRED');
    assert.equal((await auditActions(user.id, 'USER_FORCE_PASSWORD_RESET'))[0]!.metadata.mode, 'REQUIRE_CHANGE');
  });

  it('can also mail a reset link, which retires older links, and refuses accounts with no password', async () => {
    const { user } = await signedInCustomer();
    const before = (await userRow(user.id)).credentialVersion as number;
    world.expectStatus(await world.call('POST', `/users/${user.id}/force-password-reset`, world.admin, { mode: 'SEND_LINK', reason: WHY }), 200, 'send link');
    assert.equal((await userRow(user.id)).credentialVersion, before + 1);

    const noPassword = await world.createActor('CUSTOMER');
    await rows('UPDATE users SET "passwordHash" = NULL, "googleId" = :g WHERE id = :id RETURNING id', { g: `g-${randomUUID()}`, id: noPassword.id });
    assert.equal((await world.call('POST', `/users/${noPassword.id}/force-password-reset`, world.admin, { mode: 'REQUIRE_CHANGE', reason: WHY })).status, 422);

    const blocked = await world.createActor('CUSTOMER');
    await rows(`UPDATE users SET "passwordHash" = 'x', status = 'BLOCKED' WHERE id = :id RETURNING id`, { id: blocked.id });
    assert.equal((await world.call('POST', `/users/${blocked.id}/force-password-reset`, world.admin, { mode: 'SEND_LINK', reason: WHY })).status, 422);
  });

  it('lists and ends individual sessions', async () => {
    const { user } = await signedInCustomer();
    await world.call('POST', '/auth/login', null, { email: user.email, password: PASSWORD });
    const listed = world.expectStatus(await world.call('GET', `/users/${user.id}/sessions`, world.admin), 200, 'sessions');
    assert.equal(listed.data.length, 2);
    assert.ok(listed.data.every((row: { family: string; device: string }) => row.family && row.device));
    assert.ok(!listed.text.includes('tokenHash'), 'no token material is exposed');

    const family = listed.data[0].family as string;
    world.expectStatus(await world.call('DELETE', `/users/${user.id}/sessions/${family}`, world.admin), 200, 'revoke');
    assert.equal(world.expectStatus(await world.call('GET', `/users/${user.id}/sessions`, world.admin), 200, 'again').data.length, 1);
    assert.equal((await world.call('DELETE', `/users/${user.id}/sessions/${family}`, world.admin)).status, 404);
    assert.equal((await auditActions(user.id, 'USER_SESSION_REVOKED')).length, 1);
    // Someone else's session id does not work against another account.
    const other = await signedInCustomer();
    assert.equal((await world.call('DELETE', `/users/${other.user.id}/sessions/${family}`, world.admin)).status, 404);
  });

  it('signs out every login of a store', async () => {
    const vendor = await world.createVendor();
    assert.equal((await world.call('GET', '/auth/me', vendor.owner)).status, 200);
    const reply = world.expectStatus(await world.call('POST', `/vendors/${vendor.id}/force-logout`, world.admin, { reason: WHY }), 200, 'vendor force logout');
    assert.ok(reply.data.usersLoggedOut >= 1);
    assert.equal((await world.call('GET', '/auth/me', vendor.owner)).status, 401);
    assert.equal((await auditActions(vendor.id, 'VENDOR_FORCE_LOGOUT')).length, 1);
    assert.equal((await world.call('POST', `/vendors/${randomUUID()}/force-logout`, world.admin, { reason: WHY })).status, 200, 'a store with no logins is a no-op');
  });

  it('keeps a support session working after the user changed their password, and ends it on request', async () => {
    const { user, session } = await signedInCustomer();
    world.expectStatus(await world.call('POST', `/users/${user.id}/force-logout`, world.admin, { reason: WHY }), 200, 'bump the session version');
    assert.ok(((await userRow(user.id)).sessionVersion as number) > 0);
    assert.equal((await world.call('GET', '/auth/me', session)).status, 401);

    const started = world.expectStatus(await world.call('POST', `/auth/impersonate/${user.id}`, world.admin, { reason: WHY }), 200, 'impersonate');
    const asUser: Actor = { ...user, token: started.data.accessToken as string };
    assert.equal((await world.call('GET', '/auth/me', asUser)).status, 200, 'the support token works for a user whose version is above 0');

    assert.equal((await world.call('POST', '/auth/impersonation/stop', world.admin)).status, 422, 'an ordinary session is not a support session');
    world.expectStatus(await world.call('POST', '/auth/impersonation/stop', asUser), 200, 'stop');
    assert.equal((await world.call('GET', '/auth/me', asUser)).status, 401, 'the token is dead, not just forgotten by the browser');

    const stopped = await auditActions(user.id, 'IMPERSONATION_STOPPED');
    assert.equal(stopped.length, 1);
    assert.equal(stopped[0]!.metadata.userId, user.id);
    const started2 = await auditActions(user.id, 'IMPERSONATION_STARTED');
    assert.equal(started2[0]!.metadata.userId, user.id);
  });

  it('records when someone last signed in', async () => {
    const { user } = await signedInCustomer();
    // Recorded after the reply, so give it a moment.
    for (let tries = 0; tries < 20 && !(await userRow(user.id)).lastLoginAt; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok((await userRow(user.id)).lastLoginAt);
  });
});
