import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { sequelize } from '@database/models';
import { AuditLog } from '@database/models/auditLog.model';
import { Category } from '@database/models/category.model';
import { DocumentRequirement } from '@database/models/documentRequirement.model';
import { ProductCategory } from '@database/models/productCategory.model';
import { Product } from '@database/models/product.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { Vendor } from '@database/models/vendor.model';
import { VendorDocument } from '@database/models/vendorDocument.model';
import { VendorCategory } from '@database/models/vendorCategory.model';
import { User } from '@database/models/user.model';
import { AppError } from '@core/errors/AppError';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { CATEGORY_STATUS, PRODUCT_STATUS, VENDOR_STATUS } from '@core/constants/statuses';
import { categoriesService } from '@modules/categories/categories.service';
import { notificationsService } from '@modules/notifications/notifications.service';
import { productsRepository } from '@modules/products/products.repository';
import { productsService } from '@modules/products/products.service';
import { taxService } from '@modules/tax/tax.service';
import { vendorsRepository } from '../vendors.repository';
import { vendorsService } from '../vendors.service';
import { requireApprovedVendor } from '../vendorApprovalGate';

describe('vendor registration -> KYC -> Super Admin approval -> start selling lifecycle', () => {
  afterEach(() => mock.restoreAll());

  it('blocks PENDING vendor, requires complete KYC to approve, and unlocks selling once APPROVED', async () => {
    const vendorState = {
      id: 'v-life-1',
      businessName: 'Lifecycle Studio',
      slug: 'lifecycle-studio',
      entityType: 'SOLE_PROPRIETORSHIP',
      status: VENDOR_STATUS.PENDING as string,
      kycVerified: false,
      commissionRate: null as number | null,
      bankDetails: {
        accountHolderName: 'Owner',
        bankName: 'HDFC Bank',
        accountNumber: '123456789012',
        ifscCode: 'HDFC0001234',
      },
      rejectionReason: null as string | null,
      suspensionReason: null as string | null,
    };

    mock.method(vendorsRepository, 'findById', async () => ({ ...vendorState }) as never);

    // 1. While PENDING: requireApprovedVendor blocks dashboard/selling routes
    let middlewareErr: unknown;
    await requireApprovedVendor({ user: { vendorId: vendorState.id } } as never, {} as never, (err?: unknown) => {
      middlewareErr = err;
    });
    assert.ok(middlewareErr instanceof ForbiddenError);

    // 2. While PENDING: creating a product is blocked
    await assert.rejects(
      () =>
        productsService.createDraft(
          vendorState.id,
          { name: 'Brass Lamp', categoryId: 'c1', basePrice: 499, description: 'Handcrafted' } as never,
          { actorId: 'u-vendor' },
          {} as never,
        ),
      ForbiddenError,
    );

    // 3. Super Admin cannot approve before required KYC docs are verified
    mock.method(VendorCategory, 'findAll', async () => [] as never);
    mock.method(DocumentRequirement, 'findAll', async () => [
      { documentType: 'PAN' },
      { documentType: 'AADHAAR' },
      { documentType: 'BANK_PROOF' },
    ] as never);
    mock.method(Category, 'findAll', async () => [] as never);
    mock.method(VendorDocument, 'findAll', async () => [] as never);
    await assert.rejects(
      () => vendorsService.approveVendor(vendorState.id, {}, 'u-admin'),
      (err: unknown) => err instanceof AppError && err.statusCode === 422,
    );

    // 4. Vendor uploads & Super Admin verifies all required SOLE_PROPRIETORSHIP docs (PAN, AADHAAR, BANK_PROOF)
    mock.method(VendorDocument, 'findAll', async () => [
      { id: 'd1', vendorId: vendorState.id, type: 'PAN', verified: true, verifiedById: 'u-admin', rejectionReason: null, url: 'https://cdn.example/pan.pdf' },
      { id: 'd2', vendorId: vendorState.id, type: 'AADHAAR', verified: true, verifiedById: 'u-admin', rejectionReason: null, url: 'https://cdn.example/aadhaar.pdf' },
      { id: 'd3', vendorId: vendorState.id, type: 'BANK_PROOF', verified: true, verifiedById: 'u-admin', rejectionReason: null, url: 'https://cdn.example/bank.pdf' },
    ] as never);

    mock.method(sequelize, 'transaction', async (cb: (t: object) => Promise<unknown>) => cb({}));
    mock.method(vendorsRepository, 'update', async (_id: string, patch: Record<string, unknown>) => {
      Object.assign(vendorState, patch);
      return [1] as never;
    });
    mock.method(Vendor, 'findByPk', async () => ({
      ...vendorState,
      update: async (patch: Record<string, unknown>) => {
        Object.assign(vendorState, patch);
        return vendorState;
      },
    }) as never);
    mock.method(vendorsService, 'getVendorById', async () => ({ ...vendorState, categoryIds: [], owner: null, createdByUser: null }) as never);
    mock.method(AuditLog, 'create', async () => ({}) as never);
    mock.method(User, 'findOne', async () => null as never);
    mock.method(notificationsService, 'sendVendorApproved', async () => undefined);

    const approved = await vendorsService.approveVendor(vendorState.id, { commissionRate: 10 }, 'u-admin');
    assert.equal(approved.status, VENDOR_STATUS.APPROVED);
    assert.equal(vendorState.status, VENDOR_STATUS.APPROVED);
    assert.equal(vendorState.kycVerified, true);

    // 5. Once APPROVED: requireApprovedVendor passes
    middlewareErr = undefined;
    await requireApprovedVendor({ user: { vendorId: vendorState.id } } as never, {} as never, (err?: unknown) => {
      middlewareErr = err;
    });
    assert.equal(middlewareErr, undefined);

    // 6. Once APPROVED: vendor can now create a draft product
    mock.method(Product, 'count', async () => 0 as never);
    mock.method(Product, 'findOne', async () => null as never);
    mock.method(Product, 'findAll', async () => [] as never);
    mock.method(categoriesService, 'assertActiveCategory', async () => ({ id: 'c1', status: CATEGORY_STATUS.ACTIVE }) as never);
    mock.method(Category, 'findByPk', async () => ({ id: 'c1', minPrice: null, maxPrice: null }) as never);
    mock.method(taxService, 'getGstRateRule', async () => ({ gstPercentage: 0, gstPriceBand: null }) as never);
    mock.method(productsRepository, 'create', async (fields: Record<string, unknown>) => ({
      id: 'prod-1',
      ...fields,
      status: PRODUCT_STATUS.DRAFT,
    }) as never);
    mock.method(ProductCategory, 'destroy', async () => 0 as never);
    mock.method(ProductVariant, 'findAll', async () => [] as never);
    mock.method(Product, 'update', async () => [1] as never);

    const productId = await productsService.createDraft(
      vendorState.id,
      { name: 'Brass Lamp', categoryId: 'c1', basePrice: 499, description: 'Handcrafted' } as never,
      { actorId: 'u-vendor' },
      {} as never,
    );
    assert.equal(productId, 'prod-1');
  });
});
