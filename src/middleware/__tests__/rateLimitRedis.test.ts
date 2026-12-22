import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { it } from 'node:test';
import { env } from '@config/env';
import { createRateLimitClient } from '../rateLimitRedis';

it('bounds stalled rate-limit commands and reconnects after a dropped socket', { timeout: 6000 }, async (t) => {
  const client = createRateLimitClient(env.REDIS_URL);
  client.on('error', () => {});
  try {
    if (await client.ping().catch(() => null) !== 'PONG') return t.skip('redis unavailable');
    await assert.rejects(client.blpop(`test:rate-limit:${randomUUID()}`, 3), /command timed out/i);
    const ready = once(client, 'ready');
    client.disconnect(true);
    await ready;
    assert.equal(await client.ping(), 'PONG');
  } finally {
    client.disconnect();
  }
});
