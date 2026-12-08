import type { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { anonymizeCustomer } from './anonymize';
import { updateProfileByAdmin } from './adminProfile';
import { anonymizeVendor } from '@modules/vendorControls/vendorAnonymize';
import { bulkUsers, bulkVendors } from './bulkActions';
import { streamUsersCsv } from './listExport';
import { streamVendorsCsv } from '@modules/vendorControls/vendorListExport';
import { ExportUsersQuerySchema } from './listExport';
import { ExportVendorsQuerySchema } from '@modules/vendorControls/vendorListExport';
import { listEntityActivity } from './entityActivity';
import { messageUser, messageVendor } from './adminMessage';
import { liftRestriction, setRestriction, type RestrictTarget } from './restrictMode';
import { forceLogoutUser, forceLogoutVendor, forcePasswordReset, listUserSessions, revokeUserSession } from './userSessions';
import { forcePasswordResetVendor, listVendorSessions, revokeVendorSession } from './vendorSessions';

const actor = (req: Request) => ({ id: req.user!.id });
const id = (req: Request) => req.params.id!;

/** The same actions exist for a customer and for a store; only the target differs. */
export function entityControls(kind: RestrictTarget) {
  const user = kind === 'USER';
  return {
    restrict: asyncHandler(async (req: Request, res: Response) => {
      await setRestriction(kind, id(req), req.body.reason, actor(req));
      res.json(ok({ restricted: true }));
    }),
    unrestrict: asyncHandler(async (req: Request, res: Response) => {
      await liftRestriction(kind, id(req), actor(req));
      res.json(ok({ restricted: false }));
    }),
    message: asyncHandler(async (req: Request, res: Response) => {
      res.json(ok(await (user ? messageUser : messageVendor)(id(req), req.body, actor(req))));
    }),
    forceLogout: asyncHandler(async (req: Request, res: Response) => {
      res.json(ok(user ? await forceLogoutUser(id(req), actor(req), req.body.reason) : await forceLogoutVendor(id(req), actor(req), req.body.reason)));
    }),
    forcePasswordReset: asyncHandler(async (req: Request, res: Response) => {
      res.json(ok(await (user ? forcePasswordReset : forcePasswordResetVendor)(id(req), req.body, actor(req))));
    }),
    anonymize: asyncHandler(async (req: Request, res: Response) => {
      await (user ? anonymizeCustomer(id(req), req.body, actor(req)) : anonymizeVendor(id(req), req.body, actor(req)));
      res.json(ok({ anonymized: true }));
    }),
    editProfile: asyncHandler(async (req: Request, res: Response) => {
      res.json(ok(await updateProfileByAdmin(id(req), req.body, actor(req))));
    }),
    bulk: asyncHandler(async (req: Request, res: Response) => {
      const caller = req.user as unknown as { id: string; roleId?: string; role: { name: string } };
      res.json(ok(await (user ? bulkUsers(req.body, caller) : bulkVendors(req.body, caller))));
    }),
    exportCsv: asyncHandler(async (req: Request, res: Response) => {
      if (user) await streamUsersCsv(res, ExportUsersQuerySchema.parse(req.query), actor(req).id);
      else await streamVendorsCsv(res, ExportVendorsQuerySchema.parse(req.query), actor(req).id);
    }),
    activity: asyncHandler(async (req: Request, res: Response) => {
      const { page, limit } = req.query as unknown as { page: number; limit: number };
      const result = await listEntityActivity(kind, id(req), { page, limit });
      res.json(ok(result.logs, { pagination: result.pagination }));
    }),
    sessions: asyncHandler(async (req: Request, res: Response) => {
      const query = req.query as unknown as { page: number; limit: number };
      const { sessions, pagination } = await (user ? listUserSessions : listVendorSessions)(id(req), query);
      res.json(ok(sessions, { pagination }));
    }),
    revokeSession: asyncHandler(async (req: Request, res: Response) => {
      await (user ? revokeUserSession : revokeVendorSession)(id(req), req.params.family!, actor(req));
      res.json(ok({ revoked: true }));
    }),
  };
}
