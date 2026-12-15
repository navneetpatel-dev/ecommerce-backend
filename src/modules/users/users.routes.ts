import { blockDuringSupportSession } from '@modules/userControls/impersonationGuard';
import { customerControlsRouter } from '@modules/userControls/customerControls.routes';
import { userControlsRouter } from '@modules/userControls/entityControls.routes';
import { Router } from 'express';
import * as usersController from './users.controller';
import { getOwnThemePreferences, updateOwnThemePreferences } from './themePreferences.controller';
import { UpdateThemePreferencesSchema } from './themePreferences.dto';
import { authenticate } from '@middleware/auth.middleware';
import { authorize } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { sensitiveAdminRateLimiter } from '@middleware/rateLimiter.middleware';
import { DeleteWithReasonSchema } from '@modules/userControls/deletionGuards';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import {
  UpdateUserProfileSchema,
  GetUsersQuerySchema,
  UpdateUserStatusSchema,
  CreateAddressSchema,
  UpdateAddressSchema,
  ListAssigneesQuerySchema,
  AdminCreateUserSchema,
  VendorOwnerCandidatesQuerySchema,
} from './users.dto';

const router = Router();
// Restrict, message, sessions and the rest of the Super Admin controls live in their own router.
router.use(userControlsRouter);
router.use(customerControlsRouter);
router.get('/creation-operations/:key', authenticate, authorize(PERMISSIONS.USER_MANAGE), usersController.getUserCreationOperation);

// Own profile (aliases: /me and /profile)
router.get('/me', authenticate, usersController.getProfile);
router.patch('/me', authenticate, blockDuringSupportSession, validate(UpdateUserProfileSchema), usersController.updateProfile);
router.delete('/me', authenticate, blockDuringSupportSession, usersController.deleteOwnAccount);
router.get('/me/export', authenticate, usersController.exportAccount);
router.get('/me/appearance', authenticate, blockDuringSupportSession, getOwnThemePreferences);
router.patch(
  '/me/appearance',
  authenticate,
  blockDuringSupportSession,
  validate(UpdateThemePreferencesSchema),
  updateOwnThemePreferences,
);

router.get('/profile', authenticate, usersController.getProfile);
router.patch('/profile', authenticate, blockDuringSupportSession, validate(UpdateUserProfileSchema), usersController.updateProfile);

// Addresses — before `/:id`
router.get('/addresses', authenticate, usersController.listAddresses);
router.post('/addresses', authenticate, validate(CreateAddressSchema), usersController.createAddress);
router.patch('/addresses/:addressId', authenticate, validate(UpdateAddressSchema), usersController.updateAddress);
router.delete('/addresses/:addressId', authenticate, usersController.deleteAddress);
router.post('/addresses/:addressId/default', authenticate, usersController.setDefaultAddress);

// Assignee picker for ticket / bug queues — before `/:id`
router.get(
  '/assignees',
  authenticate,
  authorize(PERMISSIONS.TICKET_MANAGE, PERMISSIONS.BUG_REPORT_MANAGE),
  validate(ListAssigneesQuerySchema, 'query'),
  usersController.listAssignees,
);

// Roles for the admin user-list filter dropdown — before `/:id`
router.get('/roles', authenticate, authorize(PERMISSIONS.USER_MANAGE), usersController.listRoles);

router.get(
  '/vendor-owner-candidates',
  authenticate,
  authorize(PERMISSIONS.VENDOR_MANAGE),
  validate(VendorOwnerCandidatesQuerySchema, 'query'),
  usersController.getVendorOwnerCandidates,
);

// Admin user management
router.get('/', authenticate, authorize(PERMISSIONS.USER_MANAGE), validate(GetUsersQuerySchema, 'query'), usersController.getUsers);
router.post('/', authenticate, authorize(PERMISSIONS.USER_MANAGE), validate(AdminCreateUserSchema), usersController.createUser);
router.get('/:id', authenticate, authorize(PERMISSIONS.USER_MANAGE), usersController.getUserById);
router.post('/:id/resend-invite', authenticate, authorize(PERMISSIONS.USER_MANAGE), usersController.resendInvite);
router.post('/:id/revoke-invite', authenticate, authorize(PERMISSIONS.USER_MANAGE), usersController.revokeInvite);
router.get('/:id/addresses', authenticate, authorize(PERMISSIONS.USER_MANAGE), usersController.getUserAddresses);
router.patch(
  '/:id/status',
  authenticate,
  authorize(PERMISSIONS.USER_MANAGE),
  validate(UpdateUserStatusSchema),
  usersController.updateUserStatus,
);
// Never undone from the screen, so it is always done for a stated reason, kept in the activity log.
router.delete('/:id', authenticate, authorize(PERMISSIONS.USER_MANAGE), sensitiveAdminRateLimiter, validate(DeleteWithReasonSchema), usersController.deleteUser);

export default router;
