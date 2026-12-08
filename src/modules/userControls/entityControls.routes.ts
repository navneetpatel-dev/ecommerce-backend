import { Router } from 'express';
import { authenticate } from '@middleware/auth.middleware';
import { authorize } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { sensitiveAdminRateLimiter } from '@middleware/rateLimiter.middleware';
import { pageLimitQuerySchema } from '@core/http/pagination';
import { PERMISSIONS, type PermissionKey } from '@core/permissions/permissionKeys';
import { AnonymizeSchema } from './anonymize';
import { AdminProfileSchema } from './adminProfile';
import { AnonymizeVendorSchema } from '@modules/vendorControls/vendorAnonymize';
import { BulkUsersSchema, BulkVendorsSchema } from './bulkActions';
import { entityControls } from './userControls.controller';
import { AdminMessageSchema, ForceLogoutSchema, ForcePasswordResetSchema, IdParamsSchema, RestrictSchema, SessionParamsSchema, UnrestrictSchema } from './userControls.dto';

function build(kind: 'USER' | 'VENDOR', permission: PermissionKey): Router {
  const router = Router();
  const c = entityControls(kind);
  const guard = [authenticate, authorize(permission)];
  const write = [...guard, sensitiveAdminRateLimiter, validate(IdParamsSchema, 'params')];
  router.post('/bulk', ...guard, sensitiveAdminRateLimiter, validate(kind === 'USER' ? BulkUsersSchema : BulkVendorsSchema), c.bulk);
  router.get('/export', ...guard, sensitiveAdminRateLimiter, c.exportCsv);
  router.post('/:id/restrict', ...write, validate(RestrictSchema), c.restrict);
  router.post('/:id/unrestrict', ...write, validate(UnrestrictSchema), c.unrestrict);
  router.post('/:id/message', ...write, validate(AdminMessageSchema), c.message);
  router.post('/:id/anonymize', ...write, validate(kind === 'USER' ? AnonymizeSchema : AnonymizeVendorSchema), c.anonymize);
  if (kind === 'USER') router.patch('/:id/admin-profile', ...write, validate(AdminProfileSchema), c.editProfile);
  router.post('/:id/force-logout', ...write, validate(ForceLogoutSchema), c.forceLogout);
  router.post('/:id/force-password-reset', ...write, validate(ForcePasswordResetSchema), c.forcePasswordReset);
  // History is read with the audit permission, which a user manager may not hold.
  router.get('/:id/activity', authenticate, authorize(PERMISSIONS.AUDIT_VIEW), validate(IdParamsSchema, 'params'), validate(pageLimitQuerySchema.strict(), 'query'), c.activity);
  router.get('/:id/sessions', ...guard, validate(IdParamsSchema, 'params'), validate(pageLimitQuerySchema.strict(), 'query'), c.sessions);
  router.delete('/:id/sessions/:family', ...write.slice(0, -1), validate(SessionParamsSchema, 'params'), c.revokeSession);
  return router;
}

/** Mounted on `/users` and `/vendors` ahead of their `/:id` routes. */
export const userControlsRouter = build('USER', PERMISSIONS.USER_MANAGE);
export const vendorControlsRouter = build('VENDOR', PERMISSIONS.VENDOR_MANAGE);
