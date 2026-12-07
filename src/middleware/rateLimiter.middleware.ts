import type { RequestHandler } from 'express';
import rateLimit, { type Options } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import Redis from 'ioredis';
import { env } from '@config/env';
import { AppError } from '@core/errors/AppError';
import { ERROR_CODES, ERROR_MESSAGES } from '@core/constants/errors';
import { sendApiError } from '@core/http/sendApiError';
import type { RedisReply } from 'rate-limit-redis';

const isDev = env.NODE_ENV === 'development';
const rateLimitRedisClient =
  env.NODE_ENV === 'test'
    ? null
    : new Redis(env.REDIS_URL, {
        maxRetriesPerRequest: 1,
        enableOfflineQueue: true,
        retryStrategy() {
          return null;
        },
      });
rateLimitRedisClient?.on('error', () => {});

function redisRateLimitStore(prefix: string) {
  // Tests use express-rate-limit's isolated memory store; production always uses Redis.
  if (!rateLimitRedisClient) return undefined;
  return new RedisStore({
    prefix: `rate-limit:${prefix}:`,
    sendCommand: (...args: string[]) => rateLimitRedisClient!.call(args[0]!, ...args.slice(1)) as Promise<RedisReply>,
  });
}

const jsonRateLimitHandler: Options['handler'] = (_req, res, _next, options) => {
  const message = options.message?.toString() || ERROR_MESSAGES.RATE_LIMITED;
  sendApiError(res, new AppError(message, options.statusCode, ERROR_CODES.RATE_LIMITED), options.statusCode);
};

export const globalRateLimiter = rateLimit({
  store: redisRateLimitStore('global'),
  passOnStoreError: true,
  windowMs: 15 * 60 * 1000,
  limit: isDev ? 2000 : 300,
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler,
  message: ERROR_MESSAGES.RATE_LIMITED,
});

/** Failed auth attempts only (successful logins are skipped). */
export const authRateLimiter = rateLimit({
  store: redisRateLimitStore('auth'),
  passOnStoreError: true,
  windowMs: 15 * 60 * 1000,
  limit: isDev ? 100 : 20,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler,
  message: ERROR_MESSAGES.AUTH_RATE_LIMITED,
});

/** OTP/email code issuance counts successful requests to prevent message flooding. */
export const otpRequestRateLimiter = rateLimit({
  store: redisRateLimitStore('otp-request'),
  passOnStoreError: true,
  windowMs: 15 * 60 * 1000,
  limit: isDev ? 50 : 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler,
  message: ERROR_MESSAGES.OTP_REQUEST_RATE_LIMITED,
});

/** Public short-link creation: a page view of a shareable product may call it, so it is generous but bounded. */
export const shortLinkCreateRateLimiter = rateLimit({
  store: redisRateLimitStore('short-link-create'),
  passOnStoreError: true,
  windowMs: 60 * 60 * 1000,
  limit: isDev ? 1000 : 120,
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler,
  message: ERROR_MESSAGES.RATE_LIMITED,
});

/** "Notify me" takes a typed email address and sends to it, so it is bounded per caller. */
export const stockAlertRateLimiter = rateLimit({
  store: redisRateLimitStore('stock-alert'),
  passOnStoreError: true,
  windowMs: 15 * 60 * 1000,
  limit: isDev ? 500 : 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler,
  message: ERROR_MESSAGES.RATE_LIMITED,
});

/** Public web-vitals beacon (one or a few per page view). */
export const webVitalsRateLimiter = rateLimit({
  store: redisRateLimitStore('web-vitals'),
  passOnStoreError: true,
  windowMs: 60 * 1000,
  limit: isDev ? 1000 : 120,
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler,
  message: ERROR_MESSAGES.RATE_LIMITED,
});

export const couponApplyRateLimiter = rateLimit({
  store: redisRateLimitStore('coupon'),
  passOnStoreError: true,
  windowMs: 60 * 1000,
  limit: isDev ? 60 : 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler,
  message: ERROR_MESSAGES.COUPON_APPLY_RATE_LIMITED,
});

/**
 * Checkout quotes that carry coupon codes. The quote is re-run on every checkout change,
 * so this is looser than /coupons/apply, but still stops codes being guessed through it.
 */
let couponQuoteLimiter: RequestHandler | null = null;
// Built on first use, not at import: its store opens a Redis connection.
const buildCouponQuoteLimiter = (): RequestHandler =>
  rateLimit({
    store: redisRateLimitStore('coupon-quote'),
    passOnStoreError: true,
    windowMs: 60 * 1000,
    limit: isDev ? 120 : 30,
    standardHeaders: true,
    legacyHeaders: false,
    handler: jsonRateLimitHandler,
    message: ERROR_MESSAGES.COUPON_APPLY_RATE_LIMITED,
  });

export const couponQuoteRateLimiter: RequestHandler = (req, res, next) => {
  const body = req.body as { couponCode?: unknown; couponCodes?: unknown } | undefined;
  const hasCodes = Boolean(body?.couponCode) || (Array.isArray(body?.couponCodes) && body.couponCodes.length > 0);
  if (!hasCodes) return next();
  couponQuoteLimiter ??= buildCouponQuoteLimiter();
  return couponQuoteLimiter(req, res, next);
};

/**
 * Admin actions that end sessions, reset credentials, restrict, erase or message a person. Counted
 * per admin, so one stolen admin token cannot be used to sweep through accounts at speed.
 */
export const sensitiveAdminRateLimiter = rateLimit({
  store: redisRateLimitStore('sensitive-admin'),
  passOnStoreError: true,
  windowMs: 10 * 60 * 1000,
  limit: isDev ? 1000 : 60,
  keyGenerator: (req) => req.user?.id ?? 'unauthenticated',
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler,
  message: ERROR_MESSAGES.RATE_LIMITED,
});
