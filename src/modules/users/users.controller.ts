import { assertNotSuperAdmin } from '@modules/userControls/adminTarget';
import { assertUserSettled, DeleteWithReasonSchema } from '@modules/userControls/deletionGuards';
import { creationKey, creationReceipt, runCreationOperation } from '@core/http/creationOperation';
import { vendorOwnerCandidates } from './vendorOwnerCandidates';
import { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { usersService } from './users.service';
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

export const getProfile = asyncHandler(async (req: Request, res: Response) => {
  const user = await usersService.getProfile(req.user!.id);
  res.json(ok(user));
});

export const updateProfile = asyncHandler(async (req: Request, res: Response) => {
  const dto = UpdateUserProfileSchema.parse(req.body);
  const user = await usersService.updateProfile(req.user!.id, dto);
  res.json(ok(user));
});

export const exportAccount = asyncHandler(async (req: Request, res: Response) => {
  const data = await usersService.exportAccountData(req.user!.id);
  res.json(ok(data));
});

export const listAddresses = asyncHandler(async (req: Request, res: Response) => {
  const addresses = await usersService.listAddresses(req.user!.id);
  res.json(ok(addresses));
});

export const createAddress = asyncHandler(async (req: Request, res: Response) => {
  const dto = CreateAddressSchema.parse(req.body);
  const address = await usersService.createAddress(req.user!.id, dto);
  res.status(201).json(ok(address));
});

export const updateAddress = asyncHandler(async (req: Request, res: Response) => {
  const dto = UpdateAddressSchema.parse(req.body);
  const address = await usersService.updateAddress(req.user!.id, req.params.addressId!, dto);
  res.json(ok(address));
});

export const deleteAddress = asyncHandler(async (req: Request, res: Response) => {
  await usersService.deleteAddress(req.user!.id, req.params.addressId!);
  res.status(204).send();
});

export const setDefaultAddress = asyncHandler(async (req: Request, res: Response) => {
  const address = await usersService.setDefaultAddress(req.user!.id, req.params.addressId!);
  res.json(ok(address));
});

export const deleteOwnAccount = asyncHandler(async (req: Request, res: Response) => {
  await usersService.deleteOwnAccount(req.user!.id);
  res.status(204).send();
});

export const getUsers = asyncHandler(async (req: Request, res: Response) => {
  const query = GetUsersQuerySchema.parse(req.query);
  const result = await usersService.getUsers(query);
  res.json(ok(result.users, { pagination: result.pagination }));
});

export const listAssignees = asyncHandler(async (req: Request, res: Response) => {
  const query = ListAssigneesQuerySchema.parse(req.query);
  const result = await usersService.listAssignees(req.user!, query);
  res.json(ok(result.users, { pagination: result.pagination }));
});

/** Roles for the admin user-list role filter dropdown. */
export const listRoles = asyncHandler(async (_req: Request, res: Response) => {
  const roles = await usersService.listRoles();
  res.json(ok(roles));
});

export const getUserById = asyncHandler(async (req: Request, res: Response) => {
  const user = await usersService.getUserById(req.params.id!);
  res.json(ok(user));
});

export const createUser = asyncHandler(async (req: Request, res: Response) => {
  const dto = AdminCreateUserSchema.parse(req.body);
  const key = creationKey(req.headers['idempotency-key']);
  const user = await runCreationOperation({
    actorId: req.user!.id,
    kind: 'USER',
    key,
    payload: dto,
    create: (t) => usersService.createUserByAdmin(req.user!.id, dto, t),
    resourceId: (value) => value.id,
    replay: async (receipt) => {
      const user = await usersService.getUserById(receipt.resourceId);
      return { ...user, creation: { ...receipt, notification: { id: '', state: user.lastInvite?.status ?? 'UNKNOWN' } } };
    },
  });
  res.status(201).json(ok(user));
});

export const resendInvite = asyncHandler(async (req: Request, res: Response) => {
  await assertNotSuperAdmin(req.params.id!);
  const result = await usersService.resendUserInvite(req.params.id!, req.user!.id);
  res.json(ok(result));
});

export const revokeInvite = asyncHandler(async (req: Request, res: Response) => {
  await assertNotSuperAdmin(req.params.id!);
  const result = await usersService.revokeUserInvite(req.params.id!, req.user!.id);
  res.json(ok(result));
});

export const getUserAddresses = asyncHandler(async (req: Request, res: Response) => {
  const addresses = await usersService.listAddresses(req.params.id!);
  res.json(ok(addresses));
});

export const updateUserStatus = asyncHandler(async (req: Request, res: Response) => {
  const dto = UpdateUserStatusSchema.parse(req.body);
  const user = await usersService.updateUserStatus(req.params.id!, dto, req.user!);
  res.json(ok(user));
});

export const deleteUser = asyncHandler(async (req: Request, res: Response) => {
  // Not a Super Admin, and not an account that still has orders, refunds or a store with open business.
  await assertNotSuperAdmin(req.params.id!);
  await assertUserSettled(req.params.id!);
  const { reason } = DeleteWithReasonSchema.parse(req.body);
  await usersService.deleteUser(req.params.id!, req.user!, reason);
  res.status(204).send();
});

export const getVendorOwnerCandidates = asyncHandler(async (req: Request, res: Response) => {
  const result = await vendorOwnerCandidates(VendorOwnerCandidatesQuerySchema.parse(req.query));
  res.json(ok(result.users, { pagination: result.pagination }));
});

export const getUserCreationOperation = asyncHandler(async (req: Request, res: Response) => {
  res.json(ok({ receipt: await creationReceipt(req.user!.id, 'USER', creationKey(req.params.key)) }));
});
