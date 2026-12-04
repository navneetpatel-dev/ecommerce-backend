import { runResourceCreation } from '@core/http/creationOperation';
import { withProductSlugRetry } from './productNames';
import { AppError } from '@core/errors/AppError';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ERROR_CODES, ERROR_MESSAGES } from '@core/constants/errors';
import { VENDOR_STATUS } from '@core/constants/statuses';
import { Vendor } from '@database/models/vendor.model';
import { productsService } from './products.service';
import { productsRepository } from './products.repository';
import { submitProductForApproval } from './productSubmission';
import { notifyListed, notifySubmitted } from './productChangeAudit';
import type { CreateProductOnBehalfRequest } from './products.dto';

/**
 * The platform lists a product for an approved vendor. It starts as a draft the vendor can see, edit and
 * submit themselves; nothing is published until a different admin approves it.
 */
export async function createProductOnBehalf(actorId: string, dto: CreateProductOnBehalfRequest, key?: string) {
  const assertVendor = async () => {
    const vendor = await Vendor.findByPk(dto.vendorId);
    if (!vendor || vendor.status !== VENDOR_STATUS.APPROVED) {
      throw new AppError(ERROR_MESSAGES.VENDOR_UNAVAILABLE, 422, ERROR_CODES.VENDOR_UNAVAILABLE);
    }
  };
  const author = { actorId, listedByPlatform: true };
  if (!key) {
    await assertVendor();
    const product = await productsService.createProduct(dto.vendorId, dto.product, author);
    void notifyListed(dto.vendorId, product.id, product.name);
    return product;
  }
  const id = await withProductSlugRetry(() => runResourceCreation({
    actorId, kind: 'PRODUCT', key, payload: { onBehalf: true, ...dto },
    create: async (t) => {
      await assertVendor();
      const productId = await productsService.createDraft(dto.vendorId, dto.product, author, t);
      t.afterCommit(() => void notifyListed(dto.vendorId, productId, dto.product.name));
      return productId;
    },
  }));
  return productsService.getProductById(id);
}

/** Submit a vendor listing with recorded consent and queue it for review. */
export async function submitProductOnBehalf(actorId: string, productId: string, consentNote: string) {
  const product = await productsRepository.findById(productId);
  if (!product) throw new NotFoundError('Product');
  const submitted = await submitProductForApproval(productsService, productId, null, actorId, { consentNote });
  void notifySubmitted(product.vendorId!, productId, submitted.name, consentNote);
  return submitted;
}
