import { randomBytes } from 'node:crypto';

// Configure the test carrier before the application imports @config/env in this process.
export const auditCarrierSecret = randomBytes(32).toString('hex');
process.env.SHIPPING_WEBHOOK_SECRETS = JSON.stringify({ auditcarrier: auditCarrierSecret });
