import { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { sendPdfDownload } from '@core/http/sendDownload';
import {
  CommissionInvoiceListQuerySchema,
  CommissionListQuerySchema,
} from './commissions.dto';
import { commissionsService } from './commissions.service';

export const list = asyncHandler(async (req: Request, res: Response) => {
  const query = CommissionListQuerySchema.parse(req.query);
  const result = await commissionsService.list(query, req.user!.vendorId);
  res.json(ok(result.commissions, { pagination: result.pagination }));
});

export const listByVendor = asyncHandler(async (req: Request, res: Response) => {
  const vendorId = req.user!.vendorId ?? req.params.vendorId!;
  const rows = await commissionsService.listByVendor(vendorId);
  res.json(ok(rows));
});

export const listInvoices = asyncHandler(async (req: Request, res: Response) => {
  const query = CommissionInvoiceListQuerySchema.parse(req.query);
  const result = await commissionsService.listInvoices(query, req.user!.vendorId);
  res.json(ok(result.invoices, { pagination: result.pagination }));
});

export const downloadInvoice = asyncHandler(async (req: Request, res: Response) => {
  const invoiceId = req.params.invoiceId!;
  const { buffer, filename } = await commissionsService.getCommissionInvoicePdf(
    invoiceId,
    req.user!.vendorId,
  );
  sendPdfDownload(res, { buffer, filename });
});
