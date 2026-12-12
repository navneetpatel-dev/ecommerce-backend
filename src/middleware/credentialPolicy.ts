import type { Request, Response } from 'express';
import { AppError } from '@core/errors/AppError';
import { sendApiError } from '@core/http/sendApiError';
/** Exact recovery surfaces; no protected business write is usable before password completion. */
export function enforceCredentialPolicy(req: Request, res: Response): boolean {
  if (!req.user?.mustChangePassword) return true;
  const path = (req.originalUrl ?? `${req.baseUrl ?? ''}${req.path ?? ''}`).split('?')[0];
  const allowed =
    (req.method === 'POST' && path === '/api/auth/impersonation/stop' && Boolean(req.user.impersonatedBy)) ||
    (req.method === 'GET' && ['/api/auth/me', '/api/users/me', '/api/users/profile', '/api/auth/sessions'].includes(path!)) ||
    (req.method === 'POST' && ['/api/auth/change-password', '/api/auth/logout', '/api/auth/resend-verification'].includes(path!)) ||
    (req.method === 'DELETE' && /^\/api\/auth\/sessions(?:\/[^/]+)?$/.test(path!));
  if (allowed) return true;
  sendApiError(res, new AppError('Change your initial password before continuing.', 403, 'PASSWORD_CHANGE_REQUIRED'));
  return false;
}
