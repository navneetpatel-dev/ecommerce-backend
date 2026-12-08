import { Router, type Request, type Response } from 'express';
import { authenticate } from '@middleware/auth.middleware';
import { authorize } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { sensitiveAdminRateLimiter } from '@middleware/rateLimiter.middleware';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { pageLimitQuerySchema } from '@core/http/pagination';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { IdParamsSchema } from '@modules/userControls/userControls.dto';
import { approveBankChange, BankDecisionSchema, BankRejectSchema, BankRequestParamsSchema, listBankChanges, rejectBankChange } from './bankChange';
import { listVendorOrderRows, listVendorPayoutRows, listVendorProductRows, VendorOrderListQuery, VendorPayoutListQuery, VendorProductListQuery } from './relatedLists';
import { DocumentExpiryParamsSchema, DocumentExpirySchema, setDocumentExpiry } from './documentExpiry';

const router = Router();
const guard = [authenticate, authorize(PERMISSIONS.VENDOR_MANAGE)];

// A store's request to move its payouts to a new bank account.
router.get(
  '/:id/bank-changes',
  ...guard,
  validate(IdParamsSchema, 'params'),
  validate(pageLimitQuerySchema.strict(), 'query'),
  asyncHandler(async (req: Request, res: Response) => {
    const { pagination, ...view } = await listBankChanges(req.params.id!, req.query as unknown as { page: number; limit: number });
    res.json(ok(view, { pagination }));
  }),
);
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

// The store page's own lists: lean rows, a page at a time.
const lists = [
  ['order-list', VendorOrderListQuery, listVendorOrderRows],
  ['product-list', VendorProductListQuery, listVendorProductRows],
  ['payout-list', VendorPayoutListQuery, listVendorPayoutRows],
] as const;
for (const [path, schema, list] of lists) {
  router.get(
    `/:id/${path}`,
    ...guard,
    validate(IdParamsSchema, 'params'),
    validate(schema, 'query'),
    asyncHandler(async (req: Request, res: Response) => {
      const { rows, pagination } = await list(req.params.id!, req.query as unknown as { page: number; limit: number; status?: string });
      res.json(ok(rows, { pagination }));
    }),
  );
}

export const vendorExtrasRouter = router;
