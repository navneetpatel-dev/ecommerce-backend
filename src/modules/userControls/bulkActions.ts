import { z } from 'zod';
import { AppError } from '@core/errors/AppError';
import { adminTagsService } from '@modules/adminTags/adminTags.service';
import { MAX_TAGS_PER_ENTITY } from '@modules/adminTags/adminTags.dto';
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
  z.object({ action: z.literal('MESSAGE'), ...AdminMessageSchema.shape }).strict(),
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
  // One at a time: every change keeps its own checks and audit entry, and a failure never stops the rest.
  for (const id of ids) {
    try {
      await run(id);
      results.push({ id, ok: true });
    } catch (error) {
      results.push({ id, ok: false, error: error instanceof AppError ? error.message : 'This one could not be changed' });
    }
  }
  return results;
}

async function changeTags(caller: Caller, type: 'USER' | 'VENDOR', id: string, tag: string, add: boolean): Promise<void> {
  const current = await adminTagsService.list(caller, type, id);
  const next = add ? [...new Set([...current, tag])] : current.filter((existing) => existing !== tag);
  if (next.length > MAX_TAGS_PER_ENTITY) throw new AppError(`At most ${MAX_TAGS_PER_ENTITY} tags`, 422, 'VALIDATION_ERROR');
  if (next.length !== current.length || next.some((value, i) => value !== current[i])) await adminTagsService.replace(caller, type, id, next);
}

export async function bulkUsers(request: BulkUsersRequest, caller: Caller): Promise<BulkResult[]> {
  const { change } = request;
  return eachId(request.ids, async (id) => {
    if (change.action === 'TAG_ADD' || change.action === 'TAG_REMOVE') return changeTags(caller, 'USER', id, change.tag, change.action === 'TAG_ADD');
    if (change.action === 'MESSAGE') return void (await messageUser(id, change, caller));
    await changeUserStatus(id, { status: change.status, reason: change.reason, blockedUntil: change.blockedUntil } as never, caller);
  });
}

export async function bulkVendors(request: BulkVendorsRequest, caller: Caller): Promise<BulkResult[]> {
  const { change } = request;
  return eachId(request.ids, async (id) => {
    if (change.action === 'TAG_ADD' || change.action === 'TAG_REMOVE') return changeTags(caller, 'VENDOR', id, change.tag, change.action === 'TAG_ADD');
    if (change.action === 'MESSAGE') return void (await messageVendor(id, change, caller));
    if (change.status === 'SUSPENDED') {
      if (!change.reason) throw new AppError('A reason is required to suspend', 422, 'VALIDATION_ERROR');
      await vendorsService.suspendVendor(id, { reason: change.reason, suspendedUntil: change.suspendedUntil, cancelActiveOrders: false }, caller.id);
    } else await vendorsService.unsuspendVendor(id, caller.id);
  });
}
