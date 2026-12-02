import { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { pageLimitQuerySchema } from '@core/http/pagination';
import { sendPdfDownload } from '@core/http/sendDownload';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { returnsService } from './returns.service';
import { cancelReturnByCustomer, notifyReturnRequested } from './returnCustomerActions';
import { withoutSellerFigures } from '@modules/orders/sellerFigures';
import { ListReturnsQuerySchema } from './returns.dto';
import { ReturnEstimateQuerySchema, estimateReturnRefund } from './returnEstimate';

export const create = asyncHandler(async (req: Request, res: Response) => {
  const created = await returnsService.create(req.user!.id, req.body);
  await notifyReturnRequested(req.user!.id, created as { id: string; subOrderId?: string | null });
  res.status(201).json(ok(withoutSellerFigures(created)));
});

export const cancelByCustomer = asyncHandler(async (req: Request, res: Response) => {
  res.json(ok(await cancelReturnByCustomer(req.params.id!, req.user!.id)));
});

/** What a return would refund, shown before the customer asks for it. */
export const estimate = asyncHandler(async (req: Request, res: Response) => {
  const query = ReturnEstimateQuerySchema.parse(req.query);
  res.json(ok(await estimateReturnRefund(req.user!.id, query)));
});

export const list = asyncHandler(async (req: Request, res: Response) => {
  const result = await returnsService.listForUser(req.user!.id, pageLimitQuerySchema.parse(req.query));
  res.json(ok(withoutSellerFigures(result.returns), { pagination: result.pagination }));
});

export const listAdmin = asyncHandler(async (req: Request, res: Response) => {
  const query = ListReturnsQuerySchema.parse(req.query);
  const result = await returnsService.listAll(query);
  res.json(ok(result.returns, { pagination: result.pagination }));
});

export const listVendor = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user?.vendorId) {
    throw new ForbiddenError(ERROR_MESSAGES.VENDOR_NOT_LINKED);
  }
  const query = ListReturnsQuerySchema.parse(req.query);
  const result = await returnsService.listForVendor(req.user.vendorId, query);
  res.json(ok(result.returns, { pagination: result.pagination }));
});

export const getById = asyncHandler(async (req: Request, res: Response) => {
  const item = await returnsService.getById(req.params.id!, {
    id: req.user!.id,
    roleId: req.user!.roleId,
    role: req.user!.role,
    vendorId: req.user!.vendorId,
  });
  res.json(ok(item));
});

export const transition = asyncHandler(async (req: Request, res: Response) => {
  const updated = await returnsService.transition(
    req.params.id!,
    req.body.status,
    req.user!.id,
    req.body.rejectionReason,
  );
  res.json(ok(updated));
});

export const retryRefund = asyncHandler(async (req: Request, res: Response) => {
  await returnsService.retryRazorpayRefund(req.params.id!, req.user!.id);
  const item = await returnsService.getById(req.params.id!, {
    id: req.user!.id,
    roleId: req.user!.roleId,
    role: req.user!.role,
    vendorId: req.user!.vendorId,
  });
  res.json(ok(item));
});

export const failedPickup = asyncHandler(async (req: Request, res: Response) => {
  res.json(ok(await returnsService.recordFailedPickup(req.params.id!, req.user!.id, req.body)));
});

export const dispatchReplacement = asyncHandler(async (req: Request, res: Response) => {
  res.json(ok(await returnsService.fulfillReplacement(req.params.id!, req.user!, req.body.trackingNumber)));
});

export const deliverReplacement = asyncHandler(async (req: Request, res: Response) => {
  res.json(ok(await returnsService.fulfillReplacement(req.params.id!, req.user!)));
});

export const restock = asyncHandler(async (req: Request, res: Response) => {
  const item = await returnsService.restock(req.params.id!, {
    id: req.user!.id,
    roleId: req.user!.roleId,
    role: req.user!.role,
    vendorId: req.user!.vendorId,
  });
  res.json(ok(item));
});

export const dispute = asyncHandler(async (req: Request, res: Response) => {
  const item = await returnsService.disputeReturn(
    req.params.id!,
    {
      id: req.user!.id,
      roleId: req.user!.roleId,
      role: req.user!.role,
      vendorId: req.user!.vendorId,
    },
    req.body,
  );
  res.json(ok(item));
});

export const resolveDispute = asyncHandler(async (req: Request, res: Response) => {
  const item = await returnsService.resolveReturnDispute(
    req.params.id!,
    req.user!.id,
    req.body,
  );
  res.json(ok(item));
});

export const remove = asyncHandler(async (req: Request, res: Response) => {
  await returnsService.delete(req.params.id!, req.user!.id);
  res.status(204).send();
});

export const downloadCreditNote = asyncHandler(async (req: Request, res: Response) => {
  const { buffer, filename } = await returnsService.getCreditNotePdf(req.params.id!, req.user!);
  sendPdfDownload(res, { buffer, filename });
});

export const downloadDebitNote = asyncHandler(async (req: Request, res: Response) => {
  const { buffer, filename } = await returnsService.getDebitNotePdf(req.params.id!, req.user!);
  sendPdfDownload(res, { buffer, filename });
});
