import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
const WHY = 'Reviewed by support after repeated disputes';

/** Emails are queued just after the response, so wait briefly for the row. */
async function waitForRows(sql: string, replacements: Record<string, unknown>, wanted: number) {
  let found: unknown[] = [];
  for (let i = 0; i < 25 && found.length < wanted; i += 1) {
    found = await rows(sql, replacements);
    if (found.length < wanted) await new Promise((resolve) => setTimeout(resolve, 120));
  }
  return found;
}

describe('Super Admin controls on customers and stores', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  describe('restrict mode', () => {
    it('lets a customer sign in and look, but refuses new purchases, reviews and questions, and tells them by email', async () => {
      const target = await world.createActor('CUSTOMER');
      const restrict = (who = world.admin, body: unknown = { reason: WHY }) => world.call('POST', `/users/${target.id}/restrict`, who, body);
      assert.equal((await restrict(null as never)).status, 401);
      assert.equal((await restrict(world.customer)).status, 403);
      assert.equal((await restrict(world.a.owner)).status, 403);
      assert.equal((await restrict(world.admin, { reason: 'short' })).status, 422);
      assert.equal((await restrict(world.admin, { reason: WHY, role: 'x' })).status, 422);
      world.expectStatus(await restrict(), 200, 'restrict');
      assert.equal((await restrict()).status, 409, 'restricting twice is refused');

      assert.equal((await world.call('GET', '/auth/me', target)).status, 200, 'still signed in');
      for (const [method, path, body] of [
        ['POST', '/checkout', { shippingAddressId: randomUUID(), paymentMethod: 'COD' }],
        ['POST', '/reviews', { productId: randomUUID(), orderItemId: randomUUID(), rating: 5, body: 'good' }],
        ['POST', '/product-qna/questions', { productId: randomUUID(), question: 'Does it come in blue?' }],
        ['POST', '/wallet/recharge', { amount: 500 }],
        ['POST', '/gift-cards/purchase', { amount: 500, recipientEmail: 'friend@example.com' }],
      ] as const) {
        const reply = await world.call(method, path, target, body);
        assert.equal(reply.status, 403, `${method} ${path}: ${reply.text}`);
        assert.equal(reply.error.code, 'ACCOUNT_RESTRICTED');
        assert.ok(!/restrict|reason|dispute/i.test(reply.error.message), 'the answer never says why');
      }
      const mail = await waitForRows(`SELECT type FROM notification_logs WHERE "userId" = :id AND type = 'ACCOUNT_RESTRICTED'`, { id: target.id }, 1);
      assert.equal(mail.length, 1, 'the customer is emailed');

      world.expectStatus(await world.call('POST', `/users/${target.id}/unrestrict`, world.admin, {}), 200, 'unrestrict');
      assert.equal((await world.call('POST', `/users/${target.id}/unrestrict`, world.admin, {})).status, 409);
      const after = await world.call('POST', '/product-qna/questions', target, { productId: randomUUID(), question: 'Does it come in blue?' });
      assert.notEqual(after.status, 403, 'allowed again: it now fails later, on the missing product');
    });

    it('stops a restricted store from listing anything new, and leaves what it already sells alone', async () => {
      const vendor = await world.createVendor();
      const before = await world.draftProduct(vendor);
      world.expectStatus(await world.call('POST', `/vendors/${vendor.id}/restrict`, world.admin, { reason: WHY }), 200, 'restrict store');
      const create = await world.call('POST', '/products', vendor.owner, { categoryId: before.categoryId, name: `Second ${unique()}`, description: 'x', basePrice: 100 });
      assert.equal(create.status, 403);
      assert.equal(create.error.code, 'ACCOUNT_RESTRICTED');
      assert.equal((await world.call('POST', `/products/${before.id}/submit`, vendor.owner)).status, 403, 'submitting is a new listing too');
      assert.equal((await world.call('GET', `/products/${before.id}`, vendor.owner)).status, 200, 'its existing products stay reachable');
      assert.equal((await world.call('GET', '/vendors/me', vendor.owner)).status, 200, 'it can still sign in and look');
      const mail = await waitForRows(`SELECT 1 FROM notification_logs WHERE "userId" = :id AND type = 'ACCOUNT_RESTRICTED'`, { id: vendor.owner.id }, 1);
      assert.equal(mail.length, 1, 'the owner is emailed');
      world.expectStatus(await world.call('POST', `/vendors/${vendor.id}/unrestrict`, world.admin, {}), 200, 'lift');
      assert.notEqual((await world.call('POST', '/products', vendor.owner, { categoryId: before.categoryId, name: `Third ${unique()}`, description: 'x', basePrice: 100 })).status, 403);
    });

    it('is never allowed on a Super Admin', async () => {
      const other = await world.createActor('SUPER_ADMIN');
      assert.equal((await world.call('POST', `/users/${other.id}/restrict`, world.admin, { reason: WHY })).status, 403);
      assert.equal((await world.call('POST', `/users/${randomUUID()}/restrict`, world.admin, { reason: WHY })).status, 404);
    });
  });

  describe('bulk actions', () => {
    it('is capped at 100, needs a reason to block, and reports each row on its own', async () => {
      const a = await world.createActor('CUSTOMER');
      const b = await world.createActor('CUSTOMER');
      const admin2 = await world.createActor('SUPER_ADMIN');
      const bulk = (body: unknown, who = world.admin) => world.call('POST', '/users/bulk', who, body);
      assert.equal((await bulk({ ids: [a.id], change: { action: 'TAG_ADD', tag: 'watch' } }, world.customer)).status, 403);
      assert.equal((await bulk({ ids: Array.from({ length: 101 }, () => randomUUID()), change: { action: 'TAG_ADD', tag: 'watch' } })).status, 422);
      assert.equal((await bulk({ ids: [], change: { action: 'TAG_ADD', tag: 'watch' } })).status, 422);
      assert.equal((await bulk({ ids: [a.id], change: { action: 'STATUS', status: 'BLOCKED' } })).status, 422, 'blocking needs a reason');
      assert.equal((await bulk({ ids: [a.id], change: { action: 'TAG_ADD', tag: 'watch' }, extra: 1 })).status, 422);

      const tag = `bulk-${unique()}`.slice(0, 29);
      const tagged = world.expectStatus(await bulk({ ids: [a.id, b.id, admin2.id, randomUUID()], change: { action: 'TAG_ADD', tag } }), 200, 'bulk tag');
      const byId = new Map<string, { ok: boolean; error?: string }>(tagged.data.map((row: { id: string; ok: boolean; error?: string }) => [row.id, row]));
      assert.equal(byId.get(a.id)?.ok, true);
      assert.equal(byId.get(b.id)?.ok, true);
      assert.equal(byId.get(admin2.id)?.ok, false, 'a Super Admin is skipped, and the rest still done');

      const list = world.expectStatus(await world.call('GET', `/users?tag=${tag}&limit=50`, world.admin), 200, 'list by tag');
      assert.deepEqual(list.data.map((u: { id: string }) => u.id).sort(), [a.id, b.id].sort());

      const blocked = world.expectStatus(await bulk({ ids: [a.id, b.id], change: { action: 'STATUS', status: 'BLOCKED', reason: WHY } }), 200, 'bulk block');
      assert.ok(blocked.data.every((row: { ok: boolean }) => row.ok));
      assert.equal((await rows(`SELECT status FROM users WHERE id = :id`, { id: a.id }))[0]!.status, 'BLOCKED');
      const again = await bulk({ ids: [a.id], change: { action: 'STATUS', status: 'BLOCKED', reason: WHY } });
      assert.equal(again.data[0].ok, false, 'already blocked is reported, not hidden');

      const sent = world.expectStatus(await bulk({ ids: [b.id], change: { action: 'MESSAGE', subject: 'A note', message: 'We are looking into your account.', channels: ['IN_APP'] } }), 200, 'bulk message');
      assert.equal(sent.data[0].ok, true);
      assert.equal((await rows(`SELECT 1 FROM in_app_notifications WHERE "userId" = :id AND category = 'ADMIN_MESSAGE'`, { id: b.id })).length, 1);

      const removed = world.expectStatus(await bulk({ ids: [a.id, b.id], change: { action: 'TAG_REMOVE', tag } }), 200, 'bulk untag');
      assert.ok(removed.data.every((row: { ok: boolean }) => row.ok));
    });

    it('works for stores too: suspend needs a reason, unsuspend restores', async () => {
      const vendor = await world.createVendor();
      const bulk = (body: unknown) => world.call('POST', '/vendors/bulk', world.admin, body);
      assert.equal((await bulk({ ids: [vendor.id], change: { action: 'STATUS', status: 'SUSPENDED' } })).status, 422);
      const suspended = world.expectStatus(await bulk({ ids: [vendor.id], change: { action: 'STATUS', status: 'SUSPENDED', reason: WHY } }), 200, 'bulk suspend');
      assert.equal(suspended.data[0].ok, true, JSON.stringify(suspended.data));
      assert.equal((await rows(`SELECT status FROM vendors WHERE id = :id`, { id: vendor.id }))[0]!.status, 'SUSPENDED');
      const restored = world.expectStatus(await bulk({ ids: [vendor.id], change: { action: 'STATUS', status: 'APPROVED' } }), 200, 'bulk unsuspend');
      assert.equal(restored.data[0].ok, true);
    });
  });

  describe('filtered CSV export', () => {
    it('exports the customers the filters match, safe to open in a spreadsheet', async () => {
      const target = await world.createActor('CUSTOMER');
      const tag = `export-${unique()}`.slice(0, 29);
      world.expectStatus(await world.call('POST', '/users/bulk', world.admin, { ids: [target.id], change: { action: 'TAG_ADD', tag } }), 200, 'tag');
      const file = await world.call('GET', `/users/export?tag=${tag}`, world.admin);
      assert.equal(file.status, 200);
      const lines = file.text.replace(/^﻿/, '').trim().split(/\r?\n/);
      assert.match(lines[0]!, /^Name,Email,Phone,Role,Status/);
      assert.equal(lines.length, 2, 'only the one tagged customer');
      assert.ok(lines[1]!.includes(target.email));
      assert.equal((await world.call('GET', `/users/export?tag=${tag}`, world.customer)).status, 403);
      assert.equal((await world.call('GET', `/users/export?status=NOPE`, world.admin)).status, 422);
    });
  });

  describe('support sessions', () => {
    it('needs a written reason, writes a start and a stop entry, and ends the session on stop', async () => {
      const user = await world.createActor('CUSTOMER');
      const start = (body: unknown) => world.call('POST', `/auth/impersonate/${user.id}`, world.admin, body);
      assert.equal((await start(undefined)).status, 422);
      assert.equal((await start({ reason: 'short' })).status, 422);
      assert.equal((await world.call('POST', `/auth/impersonate/${user.id}`, world.customer, { reason: WHY })).status, 403);
      const started = world.expectStatus(await start({ reason: WHY }), 200, 'start');
      const asUser = { ...user, token: started.data.accessToken as string };
      assert.equal((await world.call('GET', '/auth/me', asUser)).status, 200, 'the support token works');
      world.expectStatus(await world.call('POST', '/auth/impersonation/stop', asUser), 200, 'stop');
      assert.equal((await world.call('GET', '/auth/me', asUser)).status, 401, 'the token is dead once stopped');
      const log = await rows<{ action: string; metadata: Record<string, unknown> }>(
        `SELECT action, metadata FROM audit_logs WHERE "entityId" = :id AND action IN ('IMPERSONATION_STARTED','IMPERSONATION_STOPPED') ORDER BY "createdAt"`,
        { id: user.id },
      );
      assert.deepEqual(log.map((row) => row.action), ['IMPERSONATION_STARTED', 'IMPERSONATION_STOPPED']);
      assert.equal(log[0]!.metadata.reason, WHY);
      assert.ok(!JSON.stringify(log).includes(user.email), 'no email address in the log');
    });

    it('cannot be started on a Super Admin or on yourself', async () => {
      const other = await world.createActor('SUPER_ADMIN');
      assert.equal((await world.call('POST', `/auth/impersonate/${other.id}`, world.admin, { reason: WHY })).status, 403);
      assert.equal((await world.call('POST', `/auth/impersonate/${world.admin.id}`, world.admin, { reason: WHY })).status, 422);
    });
  });

  describe('activity log', () => {
    it('records before and after for what an admin changed, with no contact details', async () => {
      const user = await world.createActor('CUSTOMER');
      world.expectStatus(await world.call('PATCH', `/users/${user.id}/status`, world.admin, { status: 'BLOCKED', reason: WHY }), 200, 'block');
      const activity = world.expectStatus(await world.call('GET', `/users/${user.id}/activity`, world.admin), 200, 'activity');
      const entry = activity.data.find((row: { action: string }) => row.action === 'USER_STATUS_UPDATED');
      assert.deepEqual(entry.metadata.before, { status: 'ACTIVE' });
      assert.equal(entry.metadata.after.status, 'BLOCKED');
      assert.ok(!JSON.stringify(activity.data).includes(user.email));
      assert.equal((await world.call('GET', `/users/${user.id}/activity`, world.customer)).status, 403);
      assert.equal((await world.call('GET', `/users/${randomUUID()}/activity`, world.admin)).status, 404);
      assert.equal((await world.call('GET', `/vendors/${world.a.id}/activity`, world.admin)).status, 200);
    });
  });

  describe('gaps closed after review', () => {
    it('refuses the older invite actions on a Super Admin too', async () => {
      const other = await world.createActor('SUPER_ADMIN');
      assert.equal((await world.call('POST', `/users/${other.id}/resend-invite`, world.admin, {})).status, 403);
      assert.equal((await world.call('POST', `/users/${other.id}/revoke-invite`, world.admin, {})).status, 403);
      assert.equal((await world.call('DELETE', `/users/${other.id}`, world.admin, { reason: WHY })).status, 403);
    });

    it('does not let a support session take over the account', async () => {
      const user = await world.createActor('CUSTOMER');
      const started = world.expectStatus(await world.call('POST', `/auth/impersonate/${user.id}`, world.admin, { reason: WHY }), 200, 'start');
      const asUser = { ...user, token: started.data.accessToken as string };
      const refused = [
        await world.call('POST', '/auth/change-password', asUser, { currentPassword: 'x', newPassword: 'New-Passw0rd!xyz', confirmPassword: 'New-Passw0rd!xyz' }),
        await world.call('PATCH', '/users/me', asUser, { name: 'Taken Over' }),
        await world.call('DELETE', '/users/me', asUser, {}),
      ];
      assert.deepEqual(refused.map((reply) => reply.status), [403, 403, 403]);
      assert.equal((await world.call('GET', '/auth/me', asUser)).status, 200, 'looking is still allowed');
    });

    it('refuses to delete a customer who still has an order in progress, and a store with open orders', async () => {
      const buyer = await world.createActor('CUSTOMER');
      const vendor = await world.createVendor();
      await rows(
        `INSERT INTO orders (id, "userId", status, "totalAmount", "shippingAddressId", "createdAt", "updatedAt")
         VALUES (gen_random_uuid(), :userId, 'PENDING', 100, :addressId, now(), now()) RETURNING id`,
        { userId: buyer.id, addressId: world.addressId },
      );
      const reason = { reason: 'Duplicate account merged by support' };
      const blocked = await world.call('DELETE', `/users/${buyer.id}`, world.admin, reason);
      assert.equal(blocked.status, 422, blocked.text);
      assert.match(blocked.error.message, /in progress/i);
      const free = await world.createActor('CUSTOMER');
      assert.equal((await world.call('DELETE', `/users/${free.id}`, world.admin)).status, 422, 'a delete without a reason is refused');
      assert.equal((await world.call('DELETE', `/users/${free.id}`, world.admin, reason)).status, 204, 'a settled customer is deleted as before');
      assert.equal((await world.call('DELETE', `/vendors/${vendor.id}`, world.admin)).status, 422, 'a store delete without a reason is refused');
      assert.equal((await world.call('DELETE', `/vendors/${vendor.id}`, world.admin, reason)).status, 204, 'a settled store is deleted as before');
      const logged = await rows<{ action: string; reason: string }>(
        `SELECT action, metadata->>'reason' AS reason FROM audit_logs
          WHERE action IN ('USER_DELETED', 'VENDOR_DELETED') AND "entityId" IN (:userId, :vendorId)`,
        { userId: free.id, vendorId: vendor.id },
      );
      assert.deepEqual(logged.map((row) => row.reason), [reason.reason, reason.reason], 'the reason is kept in the activity log');
    });

    it('records what an admin changed when editing a store', async () => {
      const vendor = await world.createVendor();
      world.expectStatus(await world.call('PATCH', `/vendors/${vendor.id}`, world.admin, { description: 'Edited by an admin for the log' }), 200, 'edit');
      const rows2 = await rows<{ metadata: { before: Record<string, unknown>; after: Record<string, unknown> } }>(
        `SELECT metadata FROM audit_logs WHERE "entityId" = :id AND action = 'VENDOR_EDITED_BY_ADMIN'`,
        { id: vendor.id },
      );
      assert.equal(rows2.length, 1);
      assert.equal(rows2[0]!.metadata.after.description, 'Edited by an admin for the log');
      assert.ok(!JSON.stringify(rows2).includes('accountNumber'), 'no bank numbers in the log');
    });
  });
  describe('who the Users list shows', () => {
    it('lists customers only: no store owner and no Super Admin, in the list, the search, the role filter or the CSV', async () => {
      const customer = await world.createActor('CUSTOMER');
      const ids = async (path: string) => {
        const reply = world.expectStatus(await world.call('GET', path, world.admin), 200, path);
        return (reply.data as Array<{ id: string }>).map((user) => user.id);
      };
      const listed = await ids(`/users?search=${encodeURIComponent(customer.email)}&limit=50`);
      assert.deepEqual(listed, [customer.id], 'a customer is listed');
      for (const hidden of [world.a.owner, world.admin]) {
        assert.deepEqual(await ids(`/users?search=${encodeURIComponent(hidden.email)}&limit=50`), [], 'found by their own email: still hidden');
      }
      const everyone = await ids('/users?limit=100');
      assert.ok(!everyone.includes(world.a.owner.id) && !everyone.includes(world.admin.id));
      const owners = await rows(`SELECT u.id FROM users u JOIN roles r ON r.id = u."roleId" WHERE r.name <> 'CUSTOMER' AND u."deletedAt" IS NULL`, {});
      const asked = world.expectStatus(await world.call('GET', '/users/roles', world.admin), 200, 'roles');
      assert.deepEqual((asked.data as Array<{ name: string }>).map((role) => role.name), ['CUSTOMER'], 'the role filter offers customers only');
      const customerRole = (asked.data as Array<{ id: string }>)[0]!.id;
      assert.ok((await ids(`/users?roleId=${customerRole}&limit=100`)).length >= 1);
      assert.ok(owners.length >= 2, 'the fixture really has non-customers to hide');
      const csv = await world.call('GET', '/users/export', world.admin);
      assert.equal(csv.status, 200);
      assert.ok(!csv.text.includes(world.a.owner.email) && !csv.text.includes(world.admin.email), 'the CSV leaves them out too');
      assert.equal((await world.call('GET', `/users/${world.a.owner.id}`, world.admin)).status, 200, 'a store owner still opens from their store page');
    });
  });
});
