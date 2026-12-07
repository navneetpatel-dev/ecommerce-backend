import { blockWhenRestricted } from '@modules/userControls/restrictMode';
import { Router } from 'express';
import { authenticate, optionalAuthenticate } from '@middleware/auth.middleware';
import { authorize, requireCustomer } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { requireApprovedVendor } from '@modules/vendors/vendorApprovalGate';
import { CreateReviewSchema, VoteReviewSchema, RespondReviewSchema, UpdateReviewSchema, FlagReviewSchema } from './reviews.dto';
import * as reviewsController from './reviews.controller';

const router = Router();

router.get('/moderation', authenticate, authorize(PERMISSIONS.REVIEW_MODERATE), reviewsController.listPending);
router.post('/', authenticate, requireCustomer, blockWhenRestricted('customer'), validate(CreateReviewSchema), reviewsController.create);
router.get('/product/:productId', optionalAuthenticate, reviewsController.getByProduct);
router.get('/product/:productId/eligibility', authenticate, reviewsController.getMyEligibility);
router.get('/my-reviews', authenticate, reviewsController.getMyReviews);
router.get('/awaiting', authenticate, reviewsController.getAwaitingReview);
router.get('/admin/vendor/:vendorId', authenticate, authorize(PERMISSIONS.REVIEW_MODERATE), reviewsController.getAdminVendorReviews);
router.get('/vendor/me', authenticate, requireApprovedVendor, authorize(PERMISSIONS.REVIEW_RESPOND), reviewsController.getVendorReviews);
router.post('/:id/flag', authenticate, requireApprovedVendor, validate(FlagReviewSchema), reviewsController.flag);
router.patch('/:id', authenticate, validate(UpdateReviewSchema), reviewsController.update);
router.delete('/:id', authenticate, reviewsController.remove);
router.post('/:id/vote', authenticate, requireCustomer, validate(VoteReviewSchema), reviewsController.vote);
router.delete('/:id/vote', authenticate, requireCustomer, reviewsController.clearVote);
router.patch('/:id/approve', authenticate, authorize(PERMISSIONS.REVIEW_MODERATE), reviewsController.approve);
router.patch('/:id/reject', authenticate, authorize(PERMISSIONS.REVIEW_MODERATE), reviewsController.reject);
router.patch('/:id/respond', authenticate, requireApprovedVendor, authorize(PERMISSIONS.REVIEW_RESPOND, PERMISSIONS.REVIEW_MODERATE), validate(RespondReviewSchema), reviewsController.respond);

export default router;
