import { Router } from 'express';
import * as categoriesController from './categories.controller';
import { getRateImpact } from './categoryChange.controller';
import { authenticate } from '@middleware/auth.middleware';
import { authorize } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import {
  AdminCategoriesQuerySchema,
  CategoryPickerQuerySchema,
  MoveCategorySchema,
  CreateCategoryAttributeSchema,
  CreateCategorySchema,
  ReorderAttributesSchema,
  ReorderCategoriesSchema,
  UpdateCategoryAttributeSchema,
  UpdateCategorySchema,
} from './categories.dto';

const router = Router();

// public category browsing (static paths before /:id)
router.get('/', categoriesController.getCategories);
router.get('/resolve', categoriesController.resolveCategoryPath);
// Hierarchical category picker (before `/:id`): one page at a time, with each category's GST.
router.get(
  '/picker',
  authenticate,
  authorize(
    PERMISSIONS.PRODUCT_CREATE,
    PERMISSIONS.PRODUCT_UPDATE,
    PERMISSIONS.PRODUCT_MANAGE,
    PERMISSIONS.CATEGORY_MANAGE,
    PERMISSIONS.TAX_MANAGE,
    PERMISSIONS.CASHBACK_MANAGE,
    PERMISSIONS.VENDOR_MANAGE,
  ),
  validate(CategoryPickerQuerySchema, 'query'),
  categoriesController.getCategoryPicker,
);
// What a move or commission change would alter in GST and commission (before `/:id`).
router.get('/rate-impact', authenticate, authorize(PERMISSIONS.CATEGORY_MANAGE), getRateImpact);
// Admin category screens: every status, a page of the tree at a time (before `/:id`).
router.get('/admin', authenticate, authorize(PERMISSIONS.CATEGORY_MANAGE), validate(AdminCategoriesQuerySchema, 'query'), categoriesController.getAdminCategories);
router.get('/admin/:id', authenticate, authorize(PERMISSIONS.CATEGORY_MANAGE), categoriesController.getAdminCategory);
router.get('/admin/:id/impact', authenticate, authorize(PERMISSIONS.CATEGORY_MANAGE), categoriesController.getCategoryImpactHandler);
router.patch('/:id/move', authenticate, authorize(PERMISSIONS.CATEGORY_MANAGE), validate(MoveCategorySchema), categoriesController.moveCategoryHandler);
router.get('/:idOrSlug/facets', categoriesController.getCategoryFacets);
// Product form: the options a variant of a product in this category may carry.
router.get(
  '/:id/variant-options',
  authenticate,
  authorize(PERMISSIONS.PRODUCT_CREATE, PERMISSIONS.PRODUCT_UPDATE, PERMISSIONS.PRODUCT_MANAGE),
  categoriesController.getVariantOptions,
);

// admin category management (static admin paths before /:id)
router.patch(
  '/reorder',
  authenticate,
  authorize(PERMISSIONS.CATEGORY_MANAGE),
  validate(ReorderCategoriesSchema),
  categoriesController.reorderCategories,
);
router.get(
  '/:categoryId/attributes',
  authenticate,
  authorize(PERMISSIONS.CATEGORY_MANAGE),
  categoriesController.listAttributes,
);
router.post(
  '/:categoryId/attributes',
  authenticate,
  authorize(PERMISSIONS.CATEGORY_MANAGE),
  validate(CreateCategoryAttributeSchema),
  categoriesController.createAttribute,
);
router.patch(
  '/:categoryId/attributes/reorder',
  authenticate,
  authorize(PERMISSIONS.CATEGORY_MANAGE),
  validate(ReorderAttributesSchema),
  categoriesController.reorderAttributes,
);
router.patch(
  '/:categoryId/attributes/:attributeId',
  authenticate,
  authorize(PERMISSIONS.CATEGORY_MANAGE),
  validate(UpdateCategoryAttributeSchema),
  categoriesController.updateAttribute,
);
router.delete(
  '/:categoryId/attributes/:attributeId',
  authenticate,
  authorize(PERMISSIONS.CATEGORY_MANAGE),
  categoriesController.deleteAttribute,
);

router.get(
  '/:id/product-count',
  authenticate,
  authorize(PERMISSIONS.CATEGORY_MANAGE),
  categoriesController.getCategoryProductCount,
);
router.get('/:id', categoriesController.getCategoryById);

router.post(
  '/',
  authenticate,
  authorize(PERMISSIONS.CATEGORY_MANAGE),
  validate(CreateCategorySchema),
  categoriesController.createCategory,
);
router.patch(
  '/:id',
  authenticate,
  authorize(PERMISSIONS.CATEGORY_MANAGE),
  validate(UpdateCategorySchema),
  categoriesController.updateCategory,
);
router.delete(
  '/:id',
  authenticate,
  authorize(PERMISSIONS.CATEGORY_MANAGE),
  categoriesController.deleteCategory,
);

export default router;
