import { Router } from 'express';
import * as usersController from './users.controller';
import { authenticate } from '@middleware/auth.middleware';
import { authorize } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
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
router.get('/creation-operations/:key', authenticate, authorize(PERMISSIONS.USER_MANAGE), usersController.getUserCreationOperation);

// Own profile (aliases: /me and /profile)
router.get('/me', authenticate, usersController.getProfile);
router.patch('/me', authenticate, validate(UpdateUserProfileSchema), usersController.updateProfile);
router.delete('/me', authenticate, usersController.deleteOwnAccount);
router.get('/me/export', authenticate, usersController.exportAccount);

router.get('/profile', authenticate, usersController.getProfile);
router.patch('/profile', authenticate, validate(UpdateUserProfileSchema), usersController.updateProfile);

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
router.delete('/:id', authenticate, authorize(PERMISSIONS.USER_MANAGE), usersController.deleteUser);

export default router;
