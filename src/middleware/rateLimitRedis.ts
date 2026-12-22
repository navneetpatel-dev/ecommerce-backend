import Redis from 'ioredis';

export function createRateLimitClient(url: string) {
  // Keep ioredis's reconnect backoff. Bound each command so even the store's
  // script reload and retry cannot stall a webhook for the entire outage.
  return new Redis(url, {
    maxRetriesPerRequest: 1,
    // A disconnected increment might already have been counted.
    autoResendUnfulfilledCommands: false,
    commandTimeout: 750,
  });
}
