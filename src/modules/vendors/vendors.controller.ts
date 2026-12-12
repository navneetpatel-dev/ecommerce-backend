import { assertVendorSettled, DeleteWithReasonSchema } from '@modules/userControls/deletionGuards';
import { withEditAudit } from '@modules/vendorControls/vendorEditAudit';
import { hasPendingBankChange, holdBankChange } from '@modules/vendorControls/bankChange';
import { withVendorAdminFields } from '@modules/vendorControls/vendorAdminFields';
import { adminService } from '@modules/admin/admin.service';
import { AdminAnalyticsQuerySchema } from '@modules/admin/admin.dto';
import { normalizeAnalyticsQuery, sendAnalyticsExport } from '@modules/admin/analyticsHttp';
import { buildKycChecklist } from './documentRequirements';
import { detectNameMismatch } from './vendorCategoryHelpers';
import type { VendorEntityType } from '@core/constants/statuses';
import { creationKey, creationReceipt, runCreationOperation } from '@core/http/creationOperation';
import { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { vendorsService } from './vendors.service';
import { signupVendorStore } from './vendorSignup';
import {
  RegisterVendorSchema,
  SignupVendorSchema,
  AdminCreateVendorSchema,
  UpdateVendorSchema,
  ApproveVendorSchema,
  RejectVendorSchema,
  SuspendVendorSchema,
  GetVendorsQuerySchema,
  VendorDirectoryQuerySchema,
  UploadDocumentSchema,
  RejectDocumentSchema,
  ResolveDocumentsQuerySchema,
  VendorAnalyticsQuerySchema,
} from './vendors.dto';

export const getPublicVendorBySlug = asyncHandler(async (req: Request, res: Response) => {
  const vendor = await vendorsService.getPublicVendorProfile(req.params.slug!);
  res.json(ok(vendor));
});

export const previewRequiredDocuments = asyncHandler(async (req: Request, res: Response) => {
  const query = ResolveDocumentsQuerySchema.parse(req.query);
  const result = await vendorsService.previewRequiredDocuments(query);
  res.json(ok(result));
});

export const signupVendor = asyncHandler(async (req: Request, res: Response) => {
  const dto = SignupVendorSchema.parse(req.body);
  const result = await signupVendorStore(dto);
  res.status(201).json(ok(result));
});

export const registerVendor = asyncHandler(async (req: Request, res: Response) => {
  const dto = RegisterVendorSchema.parse(req.body);
  const result = await vendorsService.registerVendor(req.user!.id, dto);
  res.status(201).json(ok(result));
});

export const createVendor = asyncHandler(async (req: Request, res: Response) => {
  const dto = AdminCreateVendorSchema.parse(req.body);
  const key = creationKey(req.headers['idempotency-key']);
  const result = await runCreationOperation({
    actorId: req.user!.id,
    kind: 'VENDOR',
    key,
    payload: dto,
    create: (t) => vendorsService.createVendorByAdmin(req.user!.id, dto, t),
    resourceId: (value) => value.vendor.id,
    replay: async (receipt) => {
      const vendor = await vendorsService.getVendorById(receipt.resourceId);
      const checklist = await buildKycChecklist(receipt.resourceId, vendor.entityType as VendorEntityType, vendor.categoryIds);
      const bank = vendor.bankDetails as Record<string, string> | undefined;
      return {
        vendor,
        requiredDocumentTypes: checklist.requiredDocumentTypes,
        checklist: checklist.items,
        nameMismatchWarning: detectNameMismatch(bank?.panHolderName, bank?.accountHolderName),
        creation: { outcome: 'CREATED' as const, notification: { state: vendor.owner?.lastInvite?.status ?? 'UNKNOWN' } },
      };
    },
  });
  res.status(201).json(ok(result));
});

export const getVendors = asyncHandler(async (req: Request, res: Response) => {
  const query = GetVendorsQuerySchema.parse(req.query);
  const result = await vendorsService.getVendors(query);
  res.json(ok(await withVendorAdminFields(result.vendors as Array<{ id: string }>), { pagination: result.pagination }));
});

export const listApprovedDirectory = asyncHandler(async (req: Request, res: Response) => {
  const query = VendorDirectoryQuerySchema.parse(req.query);
  const result = await vendorsService.listApprovedDirectory(query);
  res.json(ok(result.vendors, { pagination: result.pagination }));
});

export const listStorefrontVendors = asyncHandler(async (req: Request, res: Response) => {
  const query = VendorDirectoryQuerySchema.parse(req.query);
  const result = await vendorsService.listStorefrontVendors(query);
  res.json(ok(result.vendors, { pagination: result.pagination }));
});

export const getVendorById = asyncHandler(async (req: Request, res: Response) => {
  const vendor = await vendorsService.getVendorById(req.params.id!);
  res.json(ok((await withVendorAdminFields([vendor as unknown as { id: string }]))[0]));
});

export const getMyVendor = asyncHandler(async (req: Request, res: Response) => {
  const vendor = await vendorsService.getMyVendor(req.user!.vendorId);
  res.json(ok({ ...vendor, bankChangePending: await hasPendingBankChange(req.user!.vendorId) }));
});

export const updateMyVendor = asyncHandler(async (req: Request, res: Response) => {
  const dto = UpdateVendorSchema.parse(req.body);
  // A new payout account waits for a Super Admin; the rest of the save goes through.
  const { rest, pending } = await holdBankChange(req.user!.vendorId, dto, req.user!.id);
  const vendor = await vendorsService.updateMyVendor(req.user!.vendorId, rest);
  res.json(ok(pending ? { ...vendor, bankChangePending: true } : vendor));
});

export const updateVendor = asyncHandler(async (req: Request, res: Response) => {
  const dto = UpdateVendorSchema.parse(req.body);
  const vendor = await withEditAudit(req.params.id!, req.user!.id, () => vendorsService.updateVendor(req.params.id!, dto));
  res.json(ok(vendor));
});

export const approveVendor = asyncHandler(async (req: Request, res: Response) => {
  const dto = ApproveVendorSchema.parse(req.body);
  const vendor = await vendorsService.approveVendor(req.params.id!, dto, req.user!.id);
  res.json(ok(vendor));
});

export const rejectVendor = asyncHandler(async (req: Request, res: Response) => {
  const dto = RejectVendorSchema.parse(req.body);
  const vendor = await vendorsService.rejectVendor(req.params.id!, dto, req.user!.id);
  res.json(ok(vendor));
});

export const suspendVendor = asyncHandler(async (req: Request, res: Response) => {
  const dto = SuspendVendorSchema.parse(req.body);
  const vendor = await vendorsService.suspendVendor(req.params.id!, dto, req.user!.id);
  res.json(ok(vendor));
});

export const unsuspendVendor = asyncHandler(async (req: Request, res: Response) => {
  const vendor = await vendorsService.unsuspendVendor(req.params.id!, req.user!.id);
  res.json(ok(vendor));
});

export const uploadDocument = asyncHandler(async (req: Request, res: Response) => {
  const dto = UploadDocumentSchema.parse(req.body);
  const document = await vendorsService.uploadDocument(req.params.id!, dto, req.user!.id);
  res.status(201).json(ok(document));
});

export const getVendorDocuments = asyncHandler(async (req: Request, res: Response) => {
  const documents = await vendorsService.getVendorDocuments(req.params.id!);
  res.json(ok(documents));
});

export const getVendorKycChecklist = asyncHandler(async (req: Request, res: Response) => {
  const checklist = await vendorsService.getKycChecklist(req.params.id!);
  res.json(ok(checklist));
});

export const getMyKycChecklist = asyncHandler(async (req: Request, res: Response) => {
  const checklist = await vendorsService.getMyKycChecklist(req.user!.vendorId);
  res.json(ok(checklist));
});

export const verifyDocument = asyncHandler(async (req: Request, res: Response) => {
  const document = await vendorsService.verifyDocument(req.params.documentId!, req.user!.id);
  res.json(ok(document));
});

export const rejectDocument = asyncHandler(async (req: Request, res: Response) => {
  const dto = RejectDocumentSchema.parse(req.body);
  const result = await vendorsService.rejectDocument(req.params.documentId!, dto, req.user!.id);
  res.json(ok(result));
});

export const getDocumentViewUrl = asyncHandler(async (req: Request, res: Response) => {
  const result = await vendorsService.getDocumentViewUrl(req.params.documentId!, req.user!);
  res.json(ok(result));
});

export const uploadMyDocument = asyncHandler(async (req: Request, res: Response) => {
  const dto = UploadDocumentSchema.parse(req.body);
  const document = await vendorsService.uploadMyDocument(req.user!.vendorId, dto);
  res.status(201).json(ok(document));
});

export const getMyDocuments = asyncHandler(async (req: Request, res: Response) => {
  const documents = await vendorsService.getMyDocuments(req.user!.vendorId);
  res.json(ok(documents));
});

export const deleteVendor = asyncHandler(async (req: Request, res: Response) => {
  // A store with open orders, unsettled commission or payouts in flight cannot be deleted.
  await assertVendorSettled(req.params.id!);
  const { reason } = DeleteWithReasonSchema.parse(req.body);
  await vendorsService.deleteVendor(req.params.id!, req.user!.id, reason);
  res.status(204).send();
});

export const getAdminVendorDashboardSummary = asyncHandler(async (req: Request, res: Response) => {
  res.json(ok(await vendorsService.getDashboardSummary(req.params.id!, req.user)));
});

export const getAdminVendorDashboardAnalytics = asyncHandler(async (req: Request, res: Response) => {
  const query = VendorAnalyticsQuerySchema.parse(req.query);
  res.json(ok(await vendorsService.getDashboardAnalytics(req.params.id!, query)));
});

export const getDashboardSummary = asyncHandler(async (req: Request, res: Response) => {
  const summary = await vendorsService.getDashboardSummary(req.user!.vendorId!, req.user);
  res.json(ok(summary));
});

export const getDashboardAnalytics = asyncHandler(async (req: Request, res: Response) => {
  const query = VendorAnalyticsQuerySchema.parse(req.query);
  const analytics = await vendorsService.getDashboardAnalytics(req.user!.vendorId!, query);
  res.json(ok(analytics));
});

const VendorWorkspaceAnalyticsQuery = AdminAnalyticsQuerySchema.omit({ vendorId: true });

export const getAnalyticsWorkspace = asyncHandler(async (req: Request, res: Response) => {
  const query = normalizeAnalyticsQuery(VendorWorkspaceAnalyticsQuery.parse(req.query));
  res.json(ok(await adminService.getPlatformAnalytics({ ...query, vendorId: req.user!.vendorId! })));
});

export const exportAnalyticsWorkspace = asyncHandler(async (req: Request, res: Response) => {
  await sendAnalyticsExport(req, res, 'vendor');
});

export const getVendorCreationOperation = asyncHandler(async (req: Request, res: Response) => {
  res.json(ok({ receipt: await creationReceipt(req.user!.id, 'VENDOR', creationKey(req.params.key)) }));
});
