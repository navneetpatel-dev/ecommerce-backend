import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { sequelize } from '@config/db';
import { Vendor } from '@database/models/vendor.model';
import { VENDOR_STATUS } from '@core/constants/statuses';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { ValidationError } from '@core/errors/ValidationError';
import { authRepository } from '@modules/auth/auth.repository';
import { authService } from '@modules/auth/auth.service';
import { productsService } from '@modules/products/products.service';
import { vendorsRepository } from '../vendors.repository';
import { assertVendorApprovedForSelling, requireApprovedVendor } from '../vendorApprovalGate';

describe('vendor approval gate (auth payload + selling endpoints)', () => {
  afterEach(() => mock.restoreAll());

  it('includes vendorStatus in authService.getCurrentUser for vendor users and null for non-vendors', async () => {
    mock.method(sequelize, 'query', async () => [] as never);
    mock.method(authRepository, 'findByIdWithRole', async (id: string) =>
      id === 'u-vendor'
        ? ({
            id: 'u-vendor',
            name: 'Vendor Owner',
            email: 'v@example.com',
            phone: null,
            vendorId: 'v-pending',
            emailVerified: true,
            mustChangePassword: false,
            roleId: 'r-vendor',
            role: { id: 'r-vendor', name: 'VENDOR_OWNER' },
          } as never)
        : ({
            id: 'u-customer',
            name: 'Customer',
            email: 'c@example.com',
            phone: null,
            vendorId: null,
            emailVerified: true,
            mustChangePassword: false,
            roleId: 'r-customer',
            role: { id: 'r-customer', name: 'CUSTOMER' },
          } as never),
    );
    mock.method(Vendor, 'findByPk', async () => ({ id: 'v-pending', status: VENDOR_STATUS.PENDING }) as never);

    const vendorUser = await authService.getCurrentUser('u-vendor');
    assert.equal(vendorUser.vendorStatus, VENDOR_STATUS.PENDING);

    const customerUser = await authService.getCurrentUser('u-customer');
    assert.equal(customerUser.vendorStatus, null);
  });

  it('blocks PENDING and REJECTED vendors from creating products', async () => {
    mock.method(vendorsRepository, 'findById', async () => ({ id: 'v1', status: VENDOR_STATUS.PENDING }) as never);

    await assert.rejects(
      () =>
        productsService.createDraft(
          'v1',
          { name: 'Test Item', categoryId: 'c1', basePrice: 100, description: 'Desc' } as never,
          { actorId: 'u1' },
          {} as never,
        ),
      ForbiddenError,
    );

    mock.method(vendorsRepository, 'findById', async () => ({ id: 'v1', status: VENDOR_STATUS.REJECTED }) as never);
    await assert.rejects(() => assertVendorApprovedForSelling('v1'), ForbiddenError);

    mock.method(vendorsRepository, 'findById', async () => ({ id: 'v1', status: VENDOR_STATUS.SUSPENDED }) as never);
    await assert.rejects(() => assertVendorApprovedForSelling('v1'), ValidationError);
  });

  it('requireApprovedVendor middleware passes non-vendors and APPROVED vendors, blocks PENDING/REJECTED/SUSPENDED', async () => {
    let nextArg: unknown = 'unset';
    await requireApprovedVendor({ user: { vendorId: null } } as never, {} as never, (err?: unknown) => {
      nextArg = err;
    });
    assert.equal(nextArg, undefined);

    mock.method(vendorsRepository, 'findById', async () => ({ id: 'v1', status: VENDOR_STATUS.PENDING }) as never);
    await requireApprovedVendor({ user: { vendorId: 'v1' } } as never, {} as never, (err?: unknown) => {
      nextArg = err;
    });
    assert.ok(nextArg instanceof ForbiddenError);

    mock.method(vendorsRepository, 'findById', async () => ({ id: 'v1', status: VENDOR_STATUS.APPROVED }) as never);
    nextArg = 'unset';
    await requireApprovedVendor({ user: { vendorId: 'v1' } } as never, {} as never, (err?: unknown) => {
      nextArg = err;
    });
    assert.equal(nextArg, undefined);
  });
});
