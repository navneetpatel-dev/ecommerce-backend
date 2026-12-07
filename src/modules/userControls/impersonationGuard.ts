import type { NextFunction, Request, Response } from 'express';
import { ForbiddenError } from '@core/errors';

/**
 * A support session may look and help, but not take over the account: changing the password, the email or phone,
 * or deleting the account is refused while the token belongs to an admin acting as the person.
 */
export function blockDuringSupportSession(req: Request, _res: Response, next: NextFunction): void {
  if (req.user?.impersonatedBy) return next(new ForbiddenError('This cannot be done from a support session.'));
  next();
}
