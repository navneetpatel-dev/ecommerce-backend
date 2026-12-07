import { Op } from 'sequelize';
import { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { USER_STATUS, VENDOR_STATUS } from '@core/constants/statuses';
import { logger } from '@core/logger';
import { restoreIfBlockExpired } from '@modules/userControls/blockedAccount';
import { restoreVendorIfSuspensionExpired } from '@modules/vendorControls/vendorSuspension';

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const BATCH = 200;

let timer: ReturnType<typeof setInterval> | undefined;

/** Restores accounts whose timed block has ended. Safe to run on every server: each restore is one conditional update. */
export async function expireTimedBlocks(): Promise<number> {
  const due = await User.findAll({
    where: { status: USER_STATUS.BLOCKED, blockedUntil: { [Op.lte]: new Date() } },
    attributes: ['id'],
    limit: BATCH,
  });
  let restored = 0;
  for (const user of due) {
    if (await restoreIfBlockExpired(user.id)) restored += 1;
  }
  return restored;
}

/** Restores stores whose timed suspension has ended. */
export async function expireTimedSuspensions(): Promise<number> {
  const due = await Vendor.findAll({
    where: { status: VENDOR_STATUS.SUSPENDED, suspendedUntil: { [Op.lte]: new Date() } },
    attributes: ['id'],
    limit: BATCH,
  });
  let restored = 0;
  for (const vendor of due) {
    if (await restoreVendorIfSuspensionExpired(vendor.id)) restored += 1;
  }
  return restored;
}

async function sweep(): Promise<void> {
  try {
    const blocks = await expireTimedBlocks();
    const suspensions = await expireTimedSuspensions();
    if (blocks > 0 || suspensions > 0) logger.info('Timed blocks and suspensions ended', { blocks, suspensions });
  } catch (error) {
    logger.warn('Timed block sweep failed', { error: error instanceof Error ? error.message : error });
  }
}

export function startAdminExpirySweeper(): void {
  if (timer) return;
  void sweep();
  timer = setInterval(() => void sweep(), SWEEP_INTERVAL_MS);
  logger.info('Admin expiry sweeper started', { intervalMs: SWEEP_INTERVAL_MS });
}

export function stopAdminExpirySweeper(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
