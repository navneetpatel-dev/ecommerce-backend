import { blockWhenRestricted } from '@modules/userControls/restrictMode';
import { Router } from 'express';
import { authenticate, optionalAuthenticate } from '@middleware/auth.middleware';
import { authorize, requireCustomer } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { requireApprovedVendor } from '@modules/vendors/vendorApprovalGate';
import {
  AskQuestionSchema,
  AnswerQuestionSchema,
  ModerateQuestionSchema,
  UpdateAnswerSchema,
  UpdateQuestionSchema,
} from './productQna.dto';
import * as productQnaController from './productQna.controller';

const router = Router();

router.get('/moderation', authenticate, authorize(PERMISSIONS.REVIEW_MODERATE), productQnaController.listPending);
router.get(
  '/moderation/queue',
  authenticate,
  authorize(PERMISSIONS.REVIEW_MODERATE),
  productQnaController.moderationQueue,
);
router.post('/questions', authenticate, requireCustomer, blockWhenRestricted('customer'), validate(AskQuestionSchema), productQnaController.ask);
router.get('/questions/mine', authenticate, productQnaController.getMyQuestions);
router.get('/answers/mine', authenticate, productQnaController.getMyAnswers);
router.get('/admin/vendor/:vendorId/questions', authenticate, authorize(PERMISSIONS.REVIEW_MODERATE), productQnaController.getAdminVendorQuestions);
router.post('/admin/vendor/:vendorId/questions/:id/answers', authenticate, authorize(PERMISSIONS.REVIEW_MODERATE), validate(AnswerQuestionSchema), productQnaController.answerForVendor);
router.patch('/admin/vendor/:vendorId/answers/:answerId', authenticate, authorize(PERMISSIONS.REVIEW_MODERATE), validate(UpdateAnswerSchema), productQnaController.editAnswerForVendor);
router.get('/questions/vendor/me', authenticate, requireApprovedVendor, authorize(PERMISSIONS.REVIEW_RESPOND), productQnaController.getVendorQuestions);
router.get(
  '/products/:productId/questions',
  optionalAuthenticate,
  productQnaController.getByProduct,
);
router.get('/products/:productId/can-answer', authenticate, requireApprovedVendor, productQnaController.canAnswer);
router.get('/questions/:id/answers', productQnaController.getAnswers);
router.post('/questions/:id/answers', authenticate, requireApprovedVendor, validate(AnswerQuestionSchema), productQnaController.answer);
router.patch('/questions/:id', authenticate, validate(UpdateQuestionSchema), productQnaController.editQuestion);
router.delete('/questions/:id', authenticate, productQnaController.removeQuestion);
router.patch('/answers/:answerId', authenticate, requireApprovedVendor, validate(UpdateAnswerSchema), productQnaController.editAnswer);
router.delete('/answers/:answerId', authenticate, requireApprovedVendor, productQnaController.deleteAnswer);
router.patch(
  '/answers/:answerId/status',
  authenticate,
  authorize(PERMISSIONS.REVIEW_MODERATE),
  validate(ModerateQuestionSchema),
  productQnaController.moderateAnswer,
);
router.patch(
  '/questions/:id/status',
  authenticate,
  authorize(PERMISSIONS.REVIEW_MODERATE),
  validate(ModerateQuestionSchema),
  productQnaController.moderate,
);

export default router;
