import { zodValidationDetails } from '@core/http/zodValidationDetails';
import { Request, Response, NextFunction, ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError } from '@core/errors';
import { ValidationError } from '@core/errors/ValidationError';
import { logError, unwrapRootError } from '@core/logger';
import { ERROR_CODES, ERROR_MESSAGES } from '@core/constants/errors';
import { toPublicErrorBody } from '@core/http/publicError';

export const errorHandlerMiddleware: ErrorRequestHandler = (thrown: Error, req: Request, res: Response, _next: NextFunction) => {
  // A controller's own `Schema.parse(req.query)` throws a ZodError: that is bad
  // input (e.g. `?limit=500`), answered like the validate() middleware — 422 with
  // the field errors — not a 500.
  const err = thrown instanceof ZodError ? new ValidationError(zodValidationDetails(thrown)) : thrown;
  if (err instanceof AppError) {
    const rootError = unwrapRootError(err);
    logError('API error', rootError, {
      code: err.code,
      statusCode: err.statusCode,
      publicMessage: err.message,
      details: err.details,
      requestId: req.requestId,
      path: req.path,
      method: req.method,
    });

    if (err.details && typeof err.details === 'object' && err.details !== null) {
      const retryAfter = (err.details as { retryAfterSec?: unknown }).retryAfterSec;
      if (typeof retryAfter === 'number' && retryAfter > 0) {
        res.setHeader('Retry-After', String(Math.ceil(retryAfter)));
      }
    }

    res.status(err.statusCode).json({
      success: false,
      error: toPublicErrorBody(err),
    });
    return;
  }

  const sqlState =
    (err as Error & { original?: { code?: string }; parent?: { code?: string } }).original?.code ??
    (err as Error & { parent?: { code?: string } }).parent?.code;
  if (['55P03', '40P01', '40001'].includes(sqlState ?? '')) {
    res
      .status(409)
      .json({ success: false, error: { code: 'RESOURCE_BUSY', message: 'This account or record is being updated. Retry in a moment.' } });
    return;
  }

  if (isMalformedValue(err)) {
    // A non-UUID id (or other badly typed value) reached Postgres: the caller's
    // mistake, not a server fault.
    res.status(400).json({
      success: false,
      error: { code: 'INVALID_ID', message: 'That id is not valid.' },
    });
    return;
  }

  // Two requests creating the same thing at once: the database's unique rule refused the second.
  if ((err as { name?: string }).name === 'SequelizeUniqueConstraintError') {
    const conflict = err as Error & { fields?: Record<string, unknown>; original?: { constraint?: string } };
    const constraint = conflict.original?.constraint ?? '';
    const field =
      (conflict.fields && 'businessNameKey' in conflict.fields) || /business_name_key|businessNameKey/.test(constraint)
        ? 'businessName'
        : req.path.startsWith('/api/users') && conflict.fields && 'email' in conflict.fields
          ? 'email'
          : null;
    if (field) {
      const message =
        field === 'businessName' ? 'A store with this business name already exists' : 'An account with this email already exists';
      res.status(422).json({
        success: false,
        error: {
          code: ERROR_CODES.VALIDATION_ERROR,
          message,
          details: { fieldErrors: { [field]: [message] }, formErrors: [], pathErrors: { [field]: [message] } },
        },
      });
      return;
    }
    logError('Duplicate value refused', err, { requestId: req.requestId, path: req.path, method: req.method });
    res.status(409).json({
      success: false,
      error: { code: ERROR_CODES.ALREADY_EXISTS, message: ERROR_MESSAGES.ALREADY_EXISTS },
    });
    return;
  }

  logError('Unhandled error', err, {
    requestId: req.requestId,
    path: req.path,
    method: req.method,
  });

  res.status(500).json({
    success: false,
    error: {
      code: ERROR_CODES.INTERNAL_ERROR,
      message: ERROR_MESSAGES.INTERNAL_ERROR,
    },
  });
};

/** Postgres 22P02 (invalid_text_representation), e.g. `GET /api/orders/abc`. */
function isMalformedValue(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; current && depth < 4; depth += 1) {
    const candidate = current as { code?: unknown; parent?: unknown; original?: unknown; cause?: unknown };
    if (candidate.code === '22P02') return true;
    current = candidate.parent ?? candidate.original ?? candidate.cause;
  }
  return false;
}
