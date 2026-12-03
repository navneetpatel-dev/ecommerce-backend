import { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { keysetQuerySchema } from '@core/http/keysetPagination';
import { ROLES } from '@core/constants/statuses';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { findVendorOwnerUserId } from '@modules/notifications/orderNotifications';
import { sanitizeBugPageUrl } from './bugPageUrl';
import { bugReportsService } from './bugReports.service';
import { AdminBugListQuerySchema, MineBugListQuerySchema } from './bugReports.dto';

function actorFromReq(req: Request) {
  return {
    id: req.user!.id,
    vendorId: req.user!.vendorId,
    roleId: req.user!.roleId,
    role: { name: req.user!.role.name },
  };
}

/** Prefer the affected page over the report form and retain only the same-origin pathname. */
function resolvePageUrl(req: Request): string | null {
  return sanitizeBugPageUrl(req.get('x-page-url')) ?? sanitizeBugPageUrl(req.get('referer'));
}

export const create = asyncHandler(async (req: Request, res: Response) => {
  const created = await bugReportsService.create(
    actorFromReq(req),
    req.body,
    req.body as Record<string, unknown>,
    req.get('user-agent') ?? undefined,
    resolvePageUrl(req),
  );
  res.status(201).json(ok(created));
});

export const createForVendor = asyncHandler(async (req: Request, res: Response) => {
  const vendorId = req.params.vendorId!;
  const ownerId = await findVendorOwnerUserId(vendorId);
  if (!ownerId) throw new ForbiddenError(ERROR_MESSAGES.VENDOR_NOT_LINKED);
  const created = await bugReportsService.create(
    { id: ownerId, vendorId, roleId: '', role: { name: ROLES.VENDOR_OWNER } },
    req.body,
    req.body,
    req.get('user-agent'),
    resolvePageUrl(req),
    req.user!.id,
  );
  res.status(201).json(ok(created));
});

export const listMine = asyncHandler(async (req: Request, res: Response) => {
  const query = MineBugListQuerySchema.parse(req.query);
  const result = await bugReportsService.listMine(actorFromReq(req), query);
  res.json(ok(result.items, { nextCursor: result.nextCursor }));
});

export const listAdmin = asyncHandler(async (req: Request, res: Response) => {
  const query = AdminBugListQuerySchema.parse(req.query);
  const result = await bugReportsService.listAdmin(query);
  res.json(ok(result.items, { nextCursor: result.nextCursor }));
});

export const getById = asyncHandler(async (req: Request, res: Response) => {
  const bug = await bugReportsService.getById(req.params.id!, actorFromReq(req));
  res.json(ok(bug));
});

export const triage = asyncHandler(async (req: Request, res: Response) => {
  const updated = await bugReportsService.triage(
    req.params.id!,
    actorFromReq(req),
    req.body,
  );
  res.json(ok(updated));
});

export const updateAssignment = asyncHandler(async (req: Request, res: Response) => {
  const updated = await bugReportsService.updateAssignment(
    req.params.id!,
    actorFromReq(req),
    req.body,
  );
  res.json(ok(updated));
});

export const updateStatus = asyncHandler(async (req: Request, res: Response) => {
  const updated = await bugReportsService.updateStatus(
    req.params.id!,
    actorFromReq(req),
    req.body,
  );
  res.json(ok(updated));
});

export const markDuplicate = asyncHandler(async (req: Request, res: Response) => {
  const updated = await bugReportsService.markDuplicate(
    req.params.id!,
    actorFromReq(req),
    req.body,
  );
  res.json(ok(updated));
});

export const wontFix = asyncHandler(async (req: Request, res: Response) => {
  const updated = await bugReportsService.wontFix(
    req.params.id!,
    actorFromReq(req),
    req.body,
  );
  res.json(ok(updated));
});

export const verify = asyncHandler(async (req: Request, res: Response) => {
  const updated = await bugReportsService.verify(req.params.id!, actorFromReq(req));
  res.json(ok(updated));
});

export const addComment = asyncHandler(async (req: Request, res: Response) => {
  const comment = await bugReportsService.addComment(
    req.params.id!,
    actorFromReq(req),
    req.body,
  );
  res.status(201).json(ok(comment));
});

export const listComments = asyncHandler(async (req: Request, res: Response) => {
  const query = keysetQuerySchema.parse(req.query);
  const result = await bugReportsService.listComments(
    req.params.id!,
    actorFromReq(req),
    query,
  );
  res.json(ok(result.items, { nextCursor: result.nextCursor }));
});
