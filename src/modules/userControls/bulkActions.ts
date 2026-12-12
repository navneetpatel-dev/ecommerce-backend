import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { AppError } from '@core/errors/AppError';
import { adminTagsService } from '@modules/adminTags/adminTags.service';
import { vendorsService } from '@modules/vendors/vendors.service';
import { adminReason } from './userControls.dto';
import { messageUser, messageVendor, AdminMessageSchema } from './adminMessage';
import { changeUserStatus } from './userStatusControl';

/** One request touches at most this many accounts, so a wrong selection has a ceiling. */
export const BULK_MAX = 100;

const ids = z.array(z.string().uuid()).min(1).max(BULK_MAX, `Select at most ${BULK_MAX} at a time`).transform((list) => [...new Set(list)]);
const tag = z
  .string()
  .trim()
  .transform((value) => value.toLowerCase().replace(/\s+/g, '-'))
  .pipe(z.string().regex(/^[a-z0-9][a-z0-9-]{0,29}$/, 'Use up to 30 letters, numbers or hyphens'));
const future = z.coerce.date().refine((date) => date.getTime() > Date.now(), 'The end date must be in the future').refine((date) => date.getTime() - Date.now() <= 366 * 86_400_000, 'At most one year ahead');

const common = [
  z.object({ action: z.literal('TAG_ADD'), tag }).strict(),
  z.object({ action: z.literal('TAG_REMOVE'), tag }).strict(),
  z.object({ action: z.literal('MESSAGE'), ...AdminMessageSchema.shape, operationId: z.string().uuid().optional() }).strict(),
] as const;

export const BulkUsersSchema = z
  .object({
    ids,
    change: z.discriminatedUnion('action', [
      ...common,
      z.object({ action: z.literal('STATUS'), status: z.enum(['BLOCKED', 'ACTIVE']), reason: adminReason.optional(), blockedUntil: future.optional() }).strict(),
    ]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const c = value.change;
    if (c.action === 'STATUS' && c.status === 'BLOCKED' && !c.reason) ctx.addIssue({ code: 'custom', path: ['change', 'reason'], message: 'A reason is required to block' });
  });

export const BulkVendorsSchema = z
  .object({
    ids,
    change: z.discriminatedUnion('action', [
      ...common,
      z.object({ action: z.literal('STATUS'), status: z.enum(['SUSPENDED', 'APPROVED']), reason: adminReason.optional(), suspendedUntil: future.optional() }).strict(),
    ]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const c = value.change;
    if (c.action === 'STATUS' && c.status === 'SUSPENDED' && !c.reason) ctx.addIssue({ code: 'custom', path: ['change', 'reason'], message: 'A reason is required to suspend' });
  });

export type BulkUsersRequest = z.infer<typeof BulkUsersSchema>;
export type BulkVendorsRequest = z.infer<typeof BulkVendorsSchema>;
export type BulkResult = { id: string; ok: boolean; error?: string };
type Caller = { id: string; roleId?: string; role: { name: string } };

async function eachId(ids: string[], run: (id: string) => Promise<void>): Promise<BulkResult[]> {
  const results: BulkResult[] = [];
  const concurrency = 3;
  // Each target retains its own transaction and result. Keep connection use bounded.
  for (let offset = 0; offset < ids.length; offset += concurrency) {
    const batch = await Promise.all(ids.slice(offset, offset + concurrency).map(async (id): Promise<BulkResult> => {
      try {
        await run(id);
        return { id, ok: true };
      } catch (error) {
        return { id, ok: false, error: error instanceof AppError ? error.message : 'This one could not be changed' };
      }
    }));
    results.push(...batch);
  }
  return results;
}

export async function bulkUsers(request: BulkUsersRequest, caller: Caller): Promise<BulkResult[]> {
  const { change } = request;
  const operationId = change.action === 'MESSAGE' ? change.operationId ?? randomUUID() : undefined;
  return eachId(request.ids, async (id) => {
    if (change.action === 'TAG_ADD' || change.action === 'TAG_REMOVE') return void (await adminTagsService.change(caller, 'USER', id, change.tag, change.action === 'TAG_ADD'));
    if (change.action === 'MESSAGE') return void (await messageUser(id, change, caller, operationId));
    await changeUserStatus(id, { status: change.status, reason: change.reason, blockedUntil: change.blockedUntil } as never, caller);
  });
}

export async function bulkVendors(request: BulkVendorsRequest, caller: Caller): Promise<BulkResult[]> {
  const { change } = request;
  const operationId = change.action === 'MESSAGE' ? change.operationId ?? randomUUID() : undefined;
  return eachId(request.ids, async (id) => {
    if (change.action === 'TAG_ADD' || change.action === 'TAG_REMOVE') return void (await adminTagsService.change(caller, 'VENDOR', id, change.tag, change.action === 'TAG_ADD'));
    if (change.action === 'MESSAGE') return void (await messageVendor(id, change, caller, operationId));
    if (change.status === 'SUSPENDED') {
      if (!change.reason) throw new AppError('A reason is required to suspend', 422, 'VALIDATION_ERROR');
      await vendorsService.suspendVendor(id, { reason: change.reason, suspendedUntil: change.suspendedUntil, cancelActiveOrders: false }, caller.id, { returnDetails: false });
    } else await vendorsService.unsuspendVendor(id, caller.id, { returnDetails: false });
  });
}
