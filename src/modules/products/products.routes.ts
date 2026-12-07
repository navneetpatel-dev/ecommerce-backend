import { blockWhenRestricted } from '@modules/userControls/restrictMode';
import importRouter from './imports/import.routes';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import * as productsController from './products.controller';
import { authenticate, optionalAuthenticate } from '@middleware/auth.middleware';
import { authorize } from '@middleware/rbac.middleware';
import { checkOwnership, checkProductImageOwnership, checkProductVariantOwnership } from '@middleware/ownership.middleware';
import { requireApprovedVendor } from '@modules/vendors/vendorApprovalGate';
import { validate } from '@middleware/validate.middleware';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { BULK_IMPORT_LIMITS } from '@core/constants/product';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { ValidationError } from '@core/errors/ValidationError';
import {
  CreateProductSchema,
  UpdateProductSchema,
  GetProductsQuerySchema,
  RejectProductSchema,
  AddVariantSchema,
  UpdateVariantSchema,
  AddImageSchema,
  ReplaceImageSchema,
  TrackRecentlyViewedSchema,
  GstPreviewQuerySchema,
  CreateProductOnBehalfSchema,
  SubmitOnBehalfSchema,
  ApproveProductSchema,
} from './products.dto';

const router = Router();

const bulkImportUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: BULK_IMPORT_LIMITS.MAX_FILE_BYTES },
});

/** Translates multer's raw error (e.g. file-too-large) into the app's standard 422 shape. */
function bulkImportUploadMiddleware(req: Request, res: Response, next: NextFunction) {
  bulkImportUpload.single('file')(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      const maxMb = BULK_IMPORT_LIMITS.MAX_FILE_BYTES / (1024 * 1024);
      return next(
        new ValidationError(
          err.code === 'LIMIT_FILE_SIZE' ? `CSV file exceeds the ${maxMb}MB limit` : ERROR_MESSAGES.PRODUCT_BULK_IMPORT_FILE_REQUIRED,
        ),
      );
    }
    return next(err);
  });
}

// Public product browsing (optional auth so vendor/admin dashboards stay unscoped)
router.get('/', optionalAuthenticate, validate(GetProductsQuerySchema, 'query'), productsController.getProducts);
router.get('/slug/:slug', optionalAuthenticate, productsController.getProductBySlug);

// Recently viewed (registered before `/:id` so the literal path wins the match)
router.get('/recently-viewed', authenticate, productsController.getRecentlyViewed);
router.post('/recently-viewed', authenticate, validate(TrackRecentlyViewedSchema), productsController.trackRecentlyViewed);

// Vendor product form: customer price with GST for a pre-GST price (before `/:id`).
router.get(
  '/gst-preview',
  authenticate,
  requireApprovedVendor,
  authorize(PERMISSIONS.PRODUCT_CREATE, PERMISSIONS.PRODUCT_UPDATE, PERMISSIONS.PRODUCT_MANAGE),
  validate(GstPreviewQuerySchema, 'query'),
  productsController.getGstPreview,
);

router.use('/imports', importRouter);

router.get('/:id', optionalAuthenticate, productsController.getProductById);
// Public, no auth — reads only the precomputed product_affinities table.
router.get('/:id/frequently-bought-together', productsController.getFrequentlyBoughtTogether);

// Vendor product management
router.post('/', authenticate, requireApprovedVendor, blockWhenRestricted('vendor'), authorize(PERMISSIONS.PRODUCT_CREATE), validate(CreateProductSchema), productsController.createProduct);
// Assisted listing: a platform admin lists a product for an approved vendor (needs both powers, so a
// vendor, who lacks product.manage, cannot reach it) and submits it with the vendor's consent noted.
router.post(
  '/on-behalf',
  authenticate,
  authorize(PERMISSIONS.PRODUCT_MANAGE),
  authorize(PERMISSIONS.PRODUCT_CREATE),
  validate(CreateProductOnBehalfSchema),
  productsController.createProductForVendor,
);
router.post(
  '/:id/submit-on-behalf',
  authenticate,
  authorize(PERMISSIONS.PRODUCT_MANAGE),
  validate(SubmitOnBehalfSchema),
  productsController.submitForVendor,
);
// The retained CSV endpoint shares validation and row results across both roles.
router.post(
  '/bulk-import/on-behalf/:vendorId',
  authenticate,
  authorize(PERMISSIONS.PRODUCT_CREATE),
  authorize(PERMISSIONS.PRODUCT_MANAGE),
  bulkImportUploadMiddleware,
  productsController.bulkImportProducts,
);
// Vendor-self CSV bulk import
router.post(
  '/bulk-import',
  authenticate,
  requireApprovedVendor,
  authorize(PERMISSIONS.PRODUCT_CREATE),
  bulkImportUploadMiddleware,
  productsController.bulkImportProducts,
);
router.patch(
  '/:id',
  authenticate,
  requireApprovedVendor,
  authorize(PERMISSIONS.PRODUCT_UPDATE, PERMISSIONS.PRODUCT_MANAGE),
  checkOwnership('product'),
  validate(UpdateProductSchema),
  productsController.updateProduct,
);
// Deleting takes product.delete (the vendor and the Super Admin); product.manage alone can only archive.
router.delete('/:id', authenticate, requireApprovedVendor, authorize(PERMISSIONS.PRODUCT_DELETE), checkOwnership('product'), productsController.deleteProduct);
router.post(
  '/:id/submit',
  authenticate,
  requireApprovedVendor,
  blockWhenRestricted('vendor'),
  authorize(PERMISSIONS.PRODUCT_UPDATE),
  checkOwnership('product'),
  productsController.submitForApproval,
);
// Vendors can manage their own listings and Super Admin can act across stores.
router.post('/:id/pause', authenticate, requireApprovedVendor, authorize(PERMISSIONS.PRODUCT_UPDATE), checkOwnership('product'), productsController.pauseProduct);
router.post(
  '/:id/resume',
  authenticate,
  requireApprovedVendor,
  authorize(PERMISSIONS.PRODUCT_UPDATE),
  checkOwnership('product'),
  productsController.resumeProduct,
);

// Admin product approval
router.get('/:id/review-changes', authenticate, authorize(PERMISSIONS.PRODUCT_APPROVE), productsController.getReviewChanges);
router.post(
  '/:id/approve',
  authenticate,
  authorize(PERMISSIONS.PRODUCT_APPROVE),
  validate(ApproveProductSchema),
  productsController.approveProduct,
);
router.post(
  '/:id/reject',
  authenticate,
  authorize(PERMISSIONS.PRODUCT_APPROVE),
  validate(RejectProductSchema),
  productsController.rejectProduct,
);
router.post('/:id/archive', authenticate, authorize(PERMISSIONS.PRODUCT_MANAGE), productsController.archiveProduct);
router.post('/:id/unarchive', authenticate, authorize(PERMISSIONS.PRODUCT_MANAGE), productsController.unarchiveProduct);

// Variant management
router.post(
  '/:id/variants',
  authenticate,
  requireApprovedVendor,
  authorize(PERMISSIONS.PRODUCT_UPDATE, PERMISSIONS.PRODUCT_MANAGE),
  checkOwnership('product'),
  validate(AddVariantSchema),
  productsController.addVariant,
);
router.patch(
  '/variants/:variantId',
  authenticate,
  requireApprovedVendor,
  authorize(PERMISSIONS.PRODUCT_UPDATE, PERMISSIONS.PRODUCT_MANAGE),
  checkProductVariantOwnership(),
  validate(UpdateVariantSchema),
  productsController.updateVariant,
);
router.delete(
  '/variants/:variantId',
  authenticate,
  requireApprovedVendor,
  authorize(PERMISSIONS.PRODUCT_DELETE),
  checkProductVariantOwnership(),
  productsController.deleteVariant,
);

// Image management
router.post(
  '/:id/images',
  authenticate,
  requireApprovedVendor,
  authorize(PERMISSIONS.PRODUCT_UPDATE, PERMISSIONS.PRODUCT_MANAGE),
  checkOwnership('product'),
  validate(AddImageSchema),
  productsController.addImage,
);
router.patch(
  '/images/:imageId',
  authenticate,
  requireApprovedVendor,
  authorize(PERMISSIONS.PRODUCT_UPDATE, PERMISSIONS.PRODUCT_MANAGE),
  checkProductImageOwnership(),
  validate(ReplaceImageSchema),
  productsController.replaceImage,
);
router.delete(
  '/images/:imageId',
  authenticate,
  requireApprovedVendor,
  authorize(PERMISSIONS.PRODUCT_UPDATE, PERMISSIONS.PRODUCT_MANAGE),
  checkProductImageOwnership(),
  productsController.deleteImage,
);
router.patch(
  '/images/:imageId/primary',
  authenticate,
  requireApprovedVendor,
  authorize(PERMISSIONS.PRODUCT_UPDATE, PERMISSIONS.PRODUCT_MANAGE),
  checkProductImageOwnership(),
  productsController.setPrimaryImage,
);

export default router;
