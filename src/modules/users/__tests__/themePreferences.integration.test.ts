import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import jwt from 'jsonwebtoken';
import { env } from '@config/env';
import { SKIP_ON_DEV_DB, startCatalogWorld } from '../../../testHelpers/catalogFixtures';

describe('own theme preferences over HTTP', { skip: SKIP_ON_DEV_DB }, () => {
  it('isolates accounts, shares changes between sessions and merges concurrent field updates', async () => {
    const world = await startCatalogWorld();
    const path = '/users/me/appearance';
    const defaults = { colorMode: 'system', accent: 'default' };
    try {
      assert.equal((await world.call('GET', path, null)).status, 401);
      assert.equal((await world.call('PATCH', path, null, { colorMode: 'dark' })).status, 401);
      for (const actor of [world.admin, world.a.owner, world.customer]) {
        assert.deepEqual((await world.call('GET', path, actor)).data, defaults);
      }
      assert.equal((await world.call('PATCH', path, world.admin, { userId: world.customer.id, accent: 'plum' })).status, 422);
      assert.equal((await world.call('PATCH', `/users/${world.customer.id}/appearance`, world.admin, { accent: 'plum' })).status, 404);

      const changes = await Promise.all([
        world.call('PATCH', path, world.customer, { colorMode: 'dark' }),
        world.call('PATCH', path, world.customer, { accent: 'plum' }),
        world.call('PATCH', path, world.admin, { colorMode: 'light', accent: 'cobalt' }),
        world.call('PATCH', path, world.a.owner, { accent: 'sage' }),
      ]);
      for (const reply of changes) assert.equal(reply.status, 200, reply.text);

      const payload = jwt.decode(world.customer.token) as Record<string, unknown>;
      const { iat: _iat, exp: _exp, ...claims } = payload;
      const secondDevice = { ...world.customer, token: jwt.sign({ ...claims, jti: 'theme-device-2' }, env.JWT_SECRET) };
      assert.deepEqual((await world.call('GET', path, secondDevice)).data, { colorMode: 'dark', accent: 'plum' });
      assert.deepEqual((await world.call('GET', path, world.admin)).data, { colorMode: 'light', accent: 'cobalt' });
      assert.deepEqual((await world.call('GET', path, world.a.owner)).data, { colorMode: 'system', accent: 'sage' });
      assert.deepEqual((await world.call('GET', path, world.b.owner)).data, defaults);

      const supportSession = {
        ...world.customer,
        token: jwt.sign({ ...claims, jti: 'theme-support', impersonatedBy: world.admin.id }, env.JWT_SECRET),
      };
      assert.equal((await world.call('GET', path, supportSession)).status, 403);
      assert.equal((await world.call('PATCH', path, supportSession, { colorMode: 'light' })).status, 403);
    } finally {
      await world.close();
    }
  });
});
