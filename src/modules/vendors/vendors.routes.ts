import { vendorExtrasRouter } from '@modules/vendorControls/vendorExtras.routes';
import { vendorControlsRouter } from '@modules/userControls/entityControls.routes';
import { Router } from 'express';
import * as vendorsController from './vendors.controller';
import { authRateLimiter, sensitiveAdminRateLimiter } from '@middleware/rateLimiter.middleware';
import { DeleteWithReasonSchema } from '@modules/userControls/deletionGuards';
import { authenticate } from '@middleware/auth.middleware';
import { authorize } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { reportDownloadGuard } from '@modules/reports/reportExportGuard';
import { requireVendorContext } from './vendorContext.middleware';
import { requireApprovedVendor } from './vendorApprovalGate';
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
} from './vendors.dto';

const router = Router();
// Restrict, message, sessions and the rest of the Super Admin controls live in their own router.
router.use(vendorControlsRouter);
router.use(vendorExtrasRouter);
router.get('/creation-operations/:key', authenticate, authorize(PERMISSIONS.VENDOR_MANAGE), vendorsController.getVendorCreationOperation);

const vendorDashAuth = authorize(
  PERMISSIONS.PRODUCT_UPDATE,
  PERMISSIONS.PRODUCT_CREATE,
  PERMISSIONS.SUBORDER_MANAGE,
  PERMISSIONS.PAYOUT_VIEW,
);

// Store profile writes and KYC.
const vendorOwnerAuth = authorize(PERMISSIONS.PAYOUT_VIEW);

// Public storefront — APPROVED vendors only (404 otherwise)
router.get('/slug/:slug', vendorsController.getPublicVendorBySlug);

// Public vendor directory for /vendors index
router.get('/storefront', validate(VendorDirectoryQuerySchema, 'query'), vendorsController.listStorefrontVendors);

// Preview required docs before / during onboarding
router.get('/document-requirements', validate(ResolveDocumentsQuerySchema, 'query'), vendorsController.previewRequiredDocuments);

// Approved vendor directory for support ticket vendor picker
router.get('/directory', authenticate, validate(VendorDirectoryQuerySchema, 'query'), vendorsController.listApprovedDirectory);

// Public vendor registration (standalone signup with email/password OR upgrade for signed-in customer)
router.post('/signup', authRateLimiter, validate(SignupVendorSchema), vendorsController.signupVendor);
router.post('/register', authenticate, validate(RegisterVendorSchema), vendorsController.registerVendor);

// Vendor dashboard
router.get('/dashboard/summary', authenticate, vendorDashAuth, requireVendorContext, requireApprovedVendor, vendorsController.getDashboardSummary);
// authenticate only — service scopes strictly to req.user.vendorId (mirrors payouts'
// /me-style vendor scoping) and 404s when the caller has no vendor context.
router.get(
  '/dashboard/analytics',
  authenticate,
  authorize(PERMISSIONS.PAYOUT_VIEW),
  requireVendorContext,
  requireApprovedVendor,
  vendorsController.getDashboardAnalytics,
);
router.get('/dashboard/analytics/workspace', authenticate, vendorOwnerAuth, requireVendorContext, requireApprovedVendor, vendorsController.getAnalyticsWorkspace);
router.get('/dashboard/analytics/export', authenticate, vendorOwnerAuth, requireVendorContext, requireApprovedVendor, reportDownloadGuard, vendorsController.exportAnalyticsWorkspace);
router.get('/me', authenticate, vendorDashAuth, requireVendorContext, vendorsController.getMyVendor);
router.patch('/me', authenticate, vendorOwnerAuth, requireVendorContext, validate(UpdateVendorSchema), vendorsController.updateMyVendor);
router.get('/me/documents', authenticate, vendorOwnerAuth, requireVendorContext, vendorsController.getMyDocuments);
router.post(
  '/me/documents',
  authenticate,
  vendorOwnerAuth,
  requireVendorContext,
  validate(UploadDocumentSchema),
  vendorsController.uploadMyDocument,
);
router.get('/me/kyc-checklist', authenticate, vendorOwnerAuth, requireVendorContext, vendorsController.getMyKycChecklist);

// Admin vendor management (static admin document routes before /:id)
router.get(
  '/',
  authenticate,
  authorize(PERMISSIONS.VENDOR_MANAGE, PERMISSIONS.VENDOR_APPROVE),
  validate(GetVendorsQuerySchema, 'query'),
  vendorsController.getVendors,
);
router.post('/', authenticate, authorize(PERMISSIONS.VENDOR_MANAGE), validate(AdminCreateVendorSchema), vendorsController.createVendor);
router.patch('/documents/:documentId/verify', authenticate, authorize(PERMISSIONS.VENDOR_MANAGE), vendorsController.verifyDocument);
router.patch(
  '/documents/:documentId/reject',
  authenticate,
  authorize(PERMISSIONS.VENDOR_MANAGE),
  validate(RejectDocumentSchema),
  vendorsController.rejectDocument,
);
router.get(
  '/documents/:documentId/view-url',
  authenticate,
  authorize(PERMISSIONS.VENDOR_MANAGE, PERMISSIONS.VENDOR_APPROVE, PERMISSIONS.PAYOUT_VIEW),
  vendorsController.getDocumentViewUrl,
);

router.get('/:id/dashboard/summary', authenticate, authorize(PERMISSIONS.VENDOR_MANAGE), vendorsController.getAdminVendorDashboardSummary);
router.get('/:id/dashboard/analytics', authenticate, authorize(PERMISSIONS.VENDOR_MANAGE), vendorsController.getAdminVendorDashboardAnalytics);
router.get('/:id', authenticate, authorize(PERMISSIONS.VENDOR_MANAGE, PERMISSIONS.VENDOR_APPROVE), vendorsController.getVendorById);
router.patch('/:id', authenticate, authorize(PERMISSIONS.VENDOR_MANAGE), validate(UpdateVendorSchema), vendorsController.updateVendor);
// Never undone from the screen, so it is always done for a stated reason, kept in the activity log.
router.delete('/:id', authenticate, authorize(PERMISSIONS.VENDOR_MANAGE), sensitiveAdminRateLimiter, validate(DeleteWithReasonSchema), vendorsController.deleteVendor);
router.patch(
  '/:id/approve',
  authenticate,
  authorize(PERMISSIONS.VENDOR_APPROVE),
  validate(ApproveVendorSchema),
  vendorsController.approveVendor,
);
router.patch(
  '/:id/reject',
  authenticate,
  authorize(PERMISSIONS.VENDOR_APPROVE),
  validate(RejectVendorSchema),
  vendorsController.rejectVendor,
);
router.patch(
  '/:id/suspend',
  authenticate,
  authorize(PERMISSIONS.VENDOR_MANAGE),
  validate(SuspendVendorSchema),
  vendorsController.suspendVendor,
);
router.patch('/:id/unsuspend', authenticate, authorize(PERMISSIONS.VENDOR_MANAGE), vendorsController.unsuspendVendor);

router.post(
  '/:id/documents',
  authenticate,
  authorize(PERMISSIONS.VENDOR_MANAGE),
  validate(UploadDocumentSchema),
  vendorsController.uploadDocument,
);
router.get('/:id/documents', authenticate, authorize(PERMISSIONS.VENDOR_MANAGE), vendorsController.getVendorDocuments);
router.get(
  '/:id/kyc-checklist',
  authenticate,
  authorize(PERMISSIONS.VENDOR_MANAGE, PERMISSIONS.VENDOR_APPROVE),
  vendorsController.getVendorKycChecklist,
);

export default router;
