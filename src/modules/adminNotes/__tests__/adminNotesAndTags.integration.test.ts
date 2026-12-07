import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

describe('admin notes and tags', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  const targets = () => [
    { kind: 'user', id: () => world.customer.id },
    { kind: 'vendor', id: () => world.a.id },
  ];

  it('keeps notes and tags away from anyone but a platform admin', async () => {
    const noteId = randomUUID();
    const calls: Array<[string, string, unknown?]> = [
      ['GET', `/admin-notes/user/${world.customer.id}`],
      ['POST', `/admin-notes/user/${world.customer.id}`, { body: 'x' }],
      ['PATCH', `/admin-notes/note/${noteId}`, { pinned: true }],
      ['DELETE', `/admin-notes/note/${noteId}`],
      ['GET', `/admin-tags/vendor/${world.a.id}`],
      ['PUT', `/admin-tags/vendor/${world.a.id}`, { tags: ['x'] }],
      ['GET', '/admin-tags/suggestions?entityType=user'],
    ];
    for (const [method, path, body] of calls) {
      assert.equal((await world.call(method, path, null, body)).status, 401, `${method} ${path} without a token`);
      assert.equal((await world.call(method, path, world.customer, body)).status, 403, `${method} ${path} as customer`);
      assert.equal((await world.call(method, path, world.a.owner, body)).status, 403, `${method} ${path} as vendor`);
    }
  });

  for (const { kind, id } of targets()) {
    it(`adds, pins, edits and deletes a note on a ${kind}, and audits each step without the text`, async () => {
      const base = `/admin-notes/${kind}/${id()}`;
      const first = world.expectStatus(await world.call('POST', base, world.admin, { body: '  Called about the late payout  ' }), 201, 'add');
      assert.equal(first.data.body, 'Called about the late payout');
      assert.equal(first.data.pinned, false);
      const second = world.expectStatus(await world.call('POST', base, world.admin, { body: 'Second note', pinned: true }), 201, 'add pinned');

      const listed = world.expectStatus(await world.call('GET', base, world.admin), 200, 'list');
      assert.equal(listed.data[0].id, second.data.id, 'pinned first');
      assert.equal(listed.data[1].id, first.data.id);
      assert.ok(listed.data[0].authorName);

      const edited = world.expectStatus(await world.call('PATCH', `/admin-notes/note/${first.data.id}`, world.admin, { body: 'Edited', pinned: true }), 200, 'edit');
      assert.equal(edited.data.body, 'Edited');
      world.expectStatus(await world.call('DELETE', `/admin-notes/note/${second.data.id}`, world.admin), 200, 'delete');
      assert.equal((await world.call('PATCH', `/admin-notes/note/${second.data.id}`, world.admin, { pinned: false })).status, 404);
      const after = world.expectStatus(await world.call('GET', base, world.admin), 200, 'list again');
      assert.deepEqual(after.data.map((note: { id: string }) => note.id), [first.data.id]);

      const audit = await rows<{ action: string; metadata: Record<string, unknown> }>(
        `SELECT action, metadata FROM audit_logs WHERE "entityId" = :id AND action LIKE 'ADMIN_NOTE_%' ORDER BY "createdAt"`,
        { id: id() },
      );
      assert.deepEqual(audit.map((row) => row.action), ['ADMIN_NOTE_ADDED', 'ADMIN_NOTE_ADDED', 'ADMIN_NOTE_UPDATED', 'ADMIN_NOTE_DELETED']);
      assert.ok(audit.every((row) => !JSON.stringify(row.metadata).includes('late payout')), 'note text must stay out of the audit log');
      assert.ok(audit.every((row) => row.metadata[kind === 'user' ? 'userId' : 'vendorId'] === id()));
    });
  }

  it('refuses bad notes', async () => {
    const base = `/admin-notes/user/${world.customer.id}`;
    const bad: Array<[string, string, unknown, number]> = [
      ['POST', base, {}, 422],
      ['POST', base, { body: '   ' }, 422],
      ['POST', base, { body: 'x'.repeat(2001) }, 422],
      ['POST', base, { body: 'ok', authorId: world.admin.id }, 422],
      ['POST', base, { body: 'ok', pinned: 'yes' }, 422],
      ['POST', `/admin-notes/role/${world.customer.id}`, { body: 'ok' }, 422],
      ['POST', '/admin-notes/user/not-a-uuid', { body: 'ok' }, 422],
      ['POST', `/admin-notes/user/${randomUUID()}`, { body: 'ok' }, 404],
      ['GET', `${base}?limit=1000`, undefined, 422],
      ['GET', `${base}?extra=1`, undefined, 422],
      ['PATCH', `/admin-notes/note/${randomUUID()}`, { pinned: true }, 404],
      ['PATCH', `/admin-notes/note/${randomUUID()}`, {}, 422],
      ['PATCH', '/admin-notes/note/nope', { pinned: true }, 422],
      ['DELETE', `/admin-notes/note/${randomUUID()}`, undefined, 404],
    ];
    for (const [method, path, body, status] of bad) {
      const reply = await world.call(method, path, world.admin, body);
      assert.equal(reply.status, status, `${method} ${path} ${JSON.stringify(body)}: ${reply.text.slice(0, 160)}`);
    }
  });

  it('replaces a vendor or user tag set, tidying and de-duplicating, and audits what changed', async () => {
    const path = `/admin-tags/vendor/${world.a.id}`;
    const first = world.expectStatus(await world.call('PUT', path, world.admin, { tags: ['High Volume', 'high-volume', ' Watch '] }), 200, 'set');
    assert.deepEqual(first.data, ['high-volume', 'watch']);
    const second = world.expectStatus(await world.call('PUT', path, world.admin, { tags: ['watch', 'vip'] }), 200, 'replace');
    assert.deepEqual(second.data, ['vip', 'watch']);
    assert.deepEqual(world.expectStatus(await world.call('GET', path, world.admin), 200, 'get').data, ['vip', 'watch']);
    assert.deepEqual(world.expectStatus(await world.call('PUT', path, world.admin, { tags: [] }), 200, 'clear').data, []);

    const audit = await rows<{ metadata: { added: string[]; removed: string[] } }>(
      `SELECT metadata FROM audit_logs WHERE "entityId" = :id AND action = 'ADMIN_TAGS_UPDATED' ORDER BY "createdAt"`,
      { id: world.a.id },
    );
    assert.deepEqual(audit[1]!.metadata, { vendorId: world.a.id, added: ['vip'], removed: ['high-volume'] });
    const unchanged = await world.call('PUT', path, world.admin, { tags: [] });
    assert.equal(unchanged.status, 200);
    const again = await rows(`SELECT 1 FROM audit_logs WHERE "entityId" = :id AND action = 'ADMIN_TAGS_UPDATED'`, { id: world.a.id });
    assert.equal(again.length, audit.length, 'a no-change save writes no audit row');
  });

  it('refuses bad tag sets and suggests tags already in use', async () => {
    const path = `/admin-tags/user/${world.customer.id}`;
    const tooMany = Array.from({ length: 11 }, (_, index) => `tag-${index}`);
    for (const tags of [tooMany, ['x'.repeat(31)], ['bad tag!'], ['-leading'], [''], 'watch', [1]]) {
      assert.equal((await world.call('PUT', path, world.admin, { tags })).status, 422, JSON.stringify(tags));
    }
    assert.equal((await world.call('PUT', path, world.admin, { tags: [], extra: 1 })).status, 422);
    assert.equal((await world.call('PUT', `/admin-tags/user/${randomUUID()}`, world.admin, { tags: [] })).status, 404);
    world.expectStatus(await world.call('PUT', path, world.admin, { tags: ['zz-suggest-a', 'zz-suggest-b'] }), 200, 'set');
    const suggested = world.expectStatus(await world.call('GET', '/admin-tags/suggestions?entityType=user&q=ZZ-sug', world.admin), 200, 'suggest');
    assert.deepEqual(suggested.data.sort(), ['zz-suggest-a', 'zz-suggest-b']);
    assert.equal((await world.call('GET', '/admin-tags/suggestions?entityType=order', world.admin)).status, 422);
    assert.deepEqual((await world.call('GET', '/admin-tags/suggestions?entityType=user&q=%25', world.admin)).data, [], 'a wildcard is not a wildcard');
  });
});
