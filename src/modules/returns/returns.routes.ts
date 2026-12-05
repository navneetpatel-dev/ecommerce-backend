import { Router } from 'express';
import { authenticate } from '@middleware/auth.middleware';
import { authorize, requireCustomer } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { requireApprovedVendor } from '@modules/vendors/vendorApprovalGate';
import {
  CreateReturnRequestSchema, TransitionReturnSchema, DisputeReturnSchema, ResolveReturnDisputeSchema,
  FailedReturnPickupSchema, DispatchReplacementSchema,
} from './returns.dto';
import * as returnsController from './returns.controller';

const router = Router();

router.post('/', authenticate, requireCustomer, validate(CreateReturnRequestSchema), returnsController.create);
router.get('/', authenticate, returnsController.list);
router.get('/estimate', authenticate, returnsController.estimate);
router.get('/admin', authenticate, authorize(PERMISSIONS.ORDER_REFUND), returnsController.listAdmin);
router.get(
  '/vendor/me',
  authenticate,
  requireApprovedVendor,
  authorize(PERMISSIONS.SUBORDER_MANAGE),
  returnsController.listVendor,
);
router.get('/:id', authenticate, returnsController.getById);
// The shopper withdraws their own return while it is still only requested.
router.post('/:id/cancel', authenticate, requireCustomer, returnsController.cancelByCustomer);
router.get('/:id/credit-note', authenticate, returnsController.downloadCreditNote);
router.get(
  '/:id/debit-note',
  authenticate,
  requireApprovedVendor,
  // A financial document: the platform's refund permission, or the vendor's payout access.
  authorize(PERMISSIONS.ORDER_REFUND, PERMISSIONS.PAYOUT_VIEW),
  returnsController.downloadDebitNote,
);
router.patch('/:id/transition', authenticate, authorize(PERMISSIONS.ORDER_REFUND), validate(TransitionReturnSchema), returnsController.transition);
router.post('/:id/pickup-failed', authenticate, authorize(PERMISSIONS.ORDER_REFUND), validate(FailedReturnPickupSchema), returnsController.failedPickup);
router.post('/:id/replacement/dispatch', authenticate, requireApprovedVendor, authorize(PERMISSIONS.ORDER_REFUND, PERMISSIONS.SUBORDER_MANAGE), validate(DispatchReplacementSchema), returnsController.dispatchReplacement);
router.post('/:id/replacement/deliver', authenticate, authorize(PERMISSIONS.ORDER_REFUND), returnsController.deliverReplacement);
router.post(
  '/:id/restock',
  authenticate,
  requireApprovedVendor,
  authorize(PERMISSIONS.ORDER_REFUND, PERMISSIONS.SUBORDER_MANAGE),
  returnsController.restock,
);
router.post(
  '/:id/dispute',
  authenticate,
  requireApprovedVendor,
  // Disputing a return puts the customer's refund in question: same gate as the debit note.
  authorize(PERMISSIONS.ORDER_REFUND, PERMISSIONS.PAYOUT_VIEW),
  validate(DisputeReturnSchema),
  returnsController.dispute,
);
router.post(
  '/:id/resolve-dispute',
  authenticate,
  authorize(PERMISSIONS.ORDER_REFUND),
  validate(ResolveReturnDisputeSchema),
  returnsController.resolveDispute,
);
router.post('/:id/retry-refund', authenticate, authorize(PERMISSIONS.ORDER_REFUND), returnsController.retryRefund);
router.delete('/:id', authenticate, authorize(PERMISSIONS.ORDER_REFUND), returnsController.remove);

export default router;
