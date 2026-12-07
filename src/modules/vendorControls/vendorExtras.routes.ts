import { Router, type Request, type Response } from 'express';
import { authenticate } from '@middleware/auth.middleware';
import { authorize } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { sensitiveAdminRateLimiter } from '@middleware/rateLimiter.middleware';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { IdParamsSchema } from '@modules/userControls/userControls.dto';
import { approveBankChange, BankDecisionSchema, BankRejectSchema, BankRequestParamsSchema, listBankChanges, rejectBankChange } from './bankChange';
import { DocumentExpiryParamsSchema, DocumentExpirySchema, setDocumentExpiry } from './documentExpiry';

const router = Router();
const guard = [authenticate, authorize(PERMISSIONS.VENDOR_MANAGE)];

// A store's request to move its payouts to a new bank account.
router.get('/:id/bank-changes', ...guard, validate(IdParamsSchema, 'params'), asyncHandler(async (req: Request, res: Response) => res.json(ok(await listBankChanges(req.params.id!)))));
router.post(
  '/:id/bank-changes/:requestId/approve',
  ...guard,
  sensitiveAdminRateLimiter,
  validate(BankRequestParamsSchema, 'params'),
  validate(BankDecisionSchema),
  asyncHandler(async (req: Request, res: Response) => {
    await approveBankChange(req.params.id!, req.params.requestId!, req.body.note, req.user!.id);
    res.json(ok({ approved: true }));
  }),
);
router.post(
  '/:id/bank-changes/:requestId/reject',
  ...guard,
  sensitiveAdminRateLimiter,
  validate(BankRequestParamsSchema, 'params'),
  validate(BankRejectSchema),
  asyncHandler(async (req: Request, res: Response) => {
    await rejectBankChange(req.params.id!, req.params.requestId!, req.body.note, req.user!.id);
    res.json(ok({ rejected: true }));
  }),
);

// When a KYC document lapses.
router.patch(
  '/:id/documents/:documentId/expiry',
  ...guard,
  validate(DocumentExpiryParamsSchema, 'params'),
  validate(DocumentExpirySchema),
  asyncHandler(async (req: Request, res: Response) => {
    const document = await setDocumentExpiry(req.params.id!, req.params.documentId!, req.body.expiresAt, req.user!.id);
    res.json(ok({ id: document.id, expiresAt: document.expiresAt ?? null }));
  }),
);

export const vendorExtrasRouter = router;
