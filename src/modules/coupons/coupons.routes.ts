import { Router, Request, Response, NextFunction } from 'express';
import { authenticate } from '@middleware/auth.middleware';
import { authorize } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { requireApprovedVendor } from '@modules/vendors/vendorApprovalGate';
import { ROLES } from '@core/constants/statuses';
import {
  CreateCouponSchema,
  UpdateCouponSchema,
  ApplyCouponSchema,
  BatchStatusSchema,
  BulkGenerateSchema,
  StatusSchema,
  EligibleCouponsQuerySchema,
  PublicEligibleCouponsQuerySchema,
  RemoveCouponQuerySchema,
} from './coupons.dto';
import { CouponCustomerOptionsQuerySchema } from './couponCustomerOptions';
import * as couponsController from './coupons.controller';

const router = Router();

export function requireVendorOwner(req: Request, _res: Response, next: NextFunction) {
  const role = req.user?.role?.name;
  if (role === ROLES.SUPER_ADMIN) {
    return next();
  }
  if (role !== ROLES.VENDOR_OWNER || !req.user?.vendorId) {
    return next(new ForbiddenError('Only vendors can create or manage store coupons'));
  }
  return next();
}

// Customer
router.post('/apply', authenticate, validate(ApplyCouponSchema), couponsController.applyCoupon);
router.delete(
  '/remove',
  authenticate,
  validate(RemoveCouponQuerySchema, 'query'),
  couponsController.removeCoupon,
);
router.get(
  '/eligible',
  authenticate,
  validate(EligibleCouponsQuerySchema, 'query'),
  couponsController.eligibleCoupons,
);
router.get(
  '/eligible-public',
  validate(PublicEligibleCouponsQuerySchema, 'query'),
  couponsController.eligibleCouponsPublic,
);

// Vendor store coupons: the vendor's own (no COUPON_MANAGE)
router.post(
  '/vendor',
  authenticate,
  requireVendorOwner,
  requireApprovedVendor,
  validate(CreateCouponSchema),
  couponsController.createVendorCoupon,
);
router.get('/vendor', authenticate, requireVendorOwner, requireApprovedVendor, couponsController.listVendorCoupons);
router.get(
  '/vendor/absorbed-summary',
  authenticate,
  requireVendorOwner,
  requireApprovedVendor,
  couponsController.vendorAbsorbedSummary,
);
router.patch(
  '/vendor/:id',
  authenticate,
  requireVendorOwner,
  requireApprovedVendor,
  validate(UpdateCouponSchema),
  couponsController.updateCoupon,
);
router.get('/vendor/:id', authenticate, requireVendorOwner, requireApprovedVendor, couponsController.getCoupon);
router.get('/vendor/:id/analytics', authenticate, requireVendorOwner, requireApprovedVendor, couponsController.couponAnalytics);
router.patch(
  '/vendor/:id/status',
  authenticate,
  requireVendorOwner,
  requireApprovedVendor,
  validate(StatusSchema),
  couponsController.setCouponStatus,
);

// Admin
// Customers for the "specific customers" picker — before `/:id`
router.get(
  '/customer-options',
  authenticate,
  authorize(PERMISSIONS.COUPON_MANAGE),
  validate(CouponCustomerOptionsQuerySchema, 'query'),
  couponsController.customerOptions,
);
router.get('/batches', authenticate, authorize(PERMISSIONS.COUPON_MANAGE), couponsController.listBatches);
router.patch(
  '/batches/:id/status',
  authenticate,
  authorize(PERMISSIONS.COUPON_MANAGE),
  validate(BatchStatusSchema),
  couponsController.setBatchStatus,
);
router.post(
  '/jobs/notify-alerts',
  authenticate,
  authorize(PERMISSIONS.COUPON_MANAGE),
  couponsController.runCouponAlertJob,
);
router.post(
  '/bulk',
  authenticate,
  authorize(PERMISSIONS.COUPON_MANAGE),
  validate(BulkGenerateSchema),
  couponsController.bulkGenerate,
);
router.post(
  '/',
  authenticate,
  authorize(PERMISSIONS.COUPON_MANAGE),
  validate(CreateCouponSchema),
  couponsController.createCoupon,
);
router.get('/admin/vendor/:vendorId/absorbed-summary', authenticate, authorize(PERMISSIONS.COUPON_MANAGE), couponsController.adminVendorAbsorbedSummary);
router.post(
  '/admin/vendor/:vendorId',
  authenticate,
  authorize(PERMISSIONS.COUPON_MANAGE),
  validate(CreateCouponSchema),
  couponsController.createCouponOnBehalf,
);
router.patch(
  '/admin/vendor/:vendorId/:id',
  authenticate,
  authorize(PERMISSIONS.COUPON_MANAGE),
  validate(UpdateCouponSchema),
  couponsController.updateCouponOnBehalf,
);
router.get('/', authenticate, authorize(PERMISSIONS.COUPON_MANAGE), couponsController.listCoupons);
router.get('/:id/analytics', authenticate, authorize(PERMISSIONS.COUPON_MANAGE), couponsController.couponAnalytics);
router.patch(
  '/:id/status',
  authenticate,
  authorize(PERMISSIONS.COUPON_MANAGE),
  validate(StatusSchema),
  couponsController.setCouponStatus,
);
router.get('/:id', authenticate, authorize(PERMISSIONS.COUPON_MANAGE), couponsController.getCoupon);
router.patch(
  '/:id',
  authenticate,
  authorize(PERMISSIONS.COUPON_MANAGE),
  validate(UpdateCouponSchema),
  couponsController.updateCoupon,
);

export default router;
