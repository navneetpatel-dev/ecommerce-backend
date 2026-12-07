import { logger } from '@core/logger';
import { sendDueExpiryAlerts } from '@modules/vendorControls/documentExpiry';

const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
let timer: ReturnType<typeof setInterval> | undefined;

async function sweep(): Promise<void> {
  try {
    const sent = await sendDueExpiryAlerts();
    if (sent > 0) logger.info('Document expiry reminders sent', { sent });
  } catch (error) {
    logger.warn('Document expiry check failed', { error: error instanceof Error ? error.message : error });
  }
}

export function startKycExpiryJob(): void {
  if (timer) return;
  void sweep();
  timer = setInterval(() => void sweep(), SWEEP_INTERVAL_MS);
}

export function stopKycExpiryJob(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
