import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { NextFunction, Request, Response } from 'express';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { ROLES } from '@core/constants/statuses';
import { requireCustomer, requireCustomerOrGuest } from '../rbac.middleware';

function runMiddleware(
  mw: (req: Request, res: Response, next: NextFunction) => void,
  roleName?: string,
): unknown {
  let captured: unknown;
  const req = (
    roleName ? { user: { id: 'u1', role: { name: roleName } } } : {}
  ) as unknown as Request;
  mw(req, {} as Response, (err?: unknown) => {
    captured = err;
  });
  return captured;
}

describe('requireCustomer & requireCustomerOrGuest', () => {
  it('allows CUSTOMER and blocks VENDOR_OWNER and SUPER_ADMIN', () => {
    assert.equal(runMiddleware(requireCustomer, ROLES.CUSTOMER), undefined);
    assert.ok(runMiddleware(requireCustomer, ROLES.VENDOR_OWNER) instanceof ForbiddenError);
    assert.ok(runMiddleware(requireCustomer, ROLES.SUPER_ADMIN) instanceof ForbiddenError);
    assert.ok(runMiddleware(requireCustomer) instanceof ForbiddenError);
  });

  it('allows guests and CUSTOMER on mixed routes, and blocks VENDOR_OWNER and SUPER_ADMIN', () => {
    assert.equal(runMiddleware(requireCustomerOrGuest), undefined);
    assert.equal(runMiddleware(requireCustomerOrGuest, ROLES.CUSTOMER), undefined);
    assert.ok(runMiddleware(requireCustomerOrGuest, ROLES.VENDOR_OWNER) instanceof ForbiddenError);
    assert.ok(runMiddleware(requireCustomerOrGuest, ROLES.SUPER_ADMIN) instanceof ForbiddenError);
  });
});
