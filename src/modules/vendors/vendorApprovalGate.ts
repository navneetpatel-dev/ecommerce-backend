import type { NextFunction, Request, Response } from 'express';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { VENDOR_STATUS } from '@core/constants/statuses';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { vendorsRepository } from './vendors.repository';

/** Unapproved (PENDING, REJECTED, SUSPENDED) vendors cannot access selling or dashboard operations. */
export async function assertVendorApprovedForSelling(vendorId: string): Promise<void> {
  const vendor = await vendorsRepository.findById(vendorId);
  if (!vendor) throw new NotFoundError('Vendor');
  if (vendor.status === VENDOR_STATUS.SUSPENDED) {
    throw new ValidationError(ERROR_MESSAGES.VENDOR_SUSPENDED_NO_PUBLISH);
  }
  if (vendor.status !== VENDOR_STATUS.APPROVED) {
    throw new ForbiddenError('Your store must be approved before accessing selling features.');
  }
}

/**
 * Route middleware: if the caller belongs to a vendor (`req.user.vendorId`),
 * block access unless `vendor.status === APPROVED`. Non-vendor callers pass through.
 */
export async function requireApprovedVendor(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const vendorId = req.user?.vendorId;
  if (!vendorId) {
    next();
    return;
  }
  try {
    await assertVendorApprovedForSelling(vendorId);
    next();
  } catch (err) {
    next(err);
  }
}
