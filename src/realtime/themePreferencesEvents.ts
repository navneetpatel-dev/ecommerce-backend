import { randomUUID } from 'node:crypto';
import { redisClient, withRedis } from '@config/redis';
import type { Server } from 'socket.io';

const CHANNEL = 'account:theme-preferences:changed';
const instanceId = randomUUID();
let realtime: Server | undefined;

export function themePreferencesRoom(userId: string): string {
  return `account-theme:${userId}`;
}

function emitThemePreferencesChange(userId: string): void {
  realtime?.to(themePreferencesRoom(userId)).emit('theme-preferences:changed');
}

export function startThemePreferencesEvents(server: Server): void {
  realtime = server;
  const subscriber = redisClient.duplicate({
    enableOfflineQueue: true,
    retryStrategy: (attempt) => Math.min(attempt * 200, 5_000),
  });
  subscriber.on('error', () => {
    // Socket delivery on this process and the client's revalidation still work.
  });
  subscriber.on('message', (channel, message) => {
    if (channel !== CHANNEL) return;
    const [sender, userId] = message.split(':');
    if (sender !== instanceId && userId) emitThemePreferencesChange(userId);
  });
  void subscriber.subscribe(CHANNEL).catch(() => {});
  server.httpServer.once('close', () => {
    realtime = undefined;
    subscriber.disconnect();
  });
}

export function publishThemePreferencesChange(userId: string): void {
  if (!realtime) return;
  emitThemePreferencesChange(userId);
  void withRedis(() => redisClient.publish(CHANNEL, `${instanceId}:${userId}`));
}
