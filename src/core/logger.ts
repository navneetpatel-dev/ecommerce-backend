import winston from 'winston';
import DailyRotateFile from 'winston-daily-rotate-file';
import path from 'path';
import { env } from '@config/env';

// logs directory path
const logsDir = path.join(process.cwd(), 'logs');

// dev format - colorized and pretty
const devFormat = winston.format.combine(
  winston.format.colorize(),
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.printf(({ timestamp, level, message, stack, ...meta }) => {
    let log = `${timestamp} [${level}]: ${message}`;
    if (Object.keys(meta).length > 0) {
      log += `\n${JSON.stringify(meta, null, 2)}`;
    }
    if (stack) {
      log += `\n${stack}`;
    }
    return log;
  })
);

// production format - json for log aggregators
const prodFormat = winston.format.combine(
  winston.format.timestamp(),
  winston.format.errors({ stack: true }),
  winston.format.json()
);

// error logs - rotates daily, keeps 30 days, max 20mb per file
const errorFileTransport: DailyRotateFile = new DailyRotateFile({
  filename: path.join(logsDir, 'error-%DATE%.log'),
  datePattern: 'YYYY-MM-DD',
  level: 'error',
  maxSize: '20m',
  maxFiles: '30d',
  zippedArchive: true,
  format: prodFormat,
});

// combined logs - all levels, keeps 14 days, max 10mb
const combinedFileTransport: DailyRotateFile = new DailyRotateFile({
  filename: path.join(logsDir, 'combined-%DATE%.log'),
  datePattern: 'YYYY-MM-DD',
  maxSize: '10m',
  maxFiles: '14d',
  zippedArchive: true,
  format: prodFormat,
});

// app logs - info level, keeps 7 days, max 10mb
const appFileTransport: DailyRotateFile = new DailyRotateFile({
  filename: path.join(logsDir, 'app-%DATE%.log'),
  datePattern: 'YYYY-MM-DD',
  level: 'info',
  maxSize: '10m',
  maxFiles: '7d',
  zippedArchive: true,
  format: prodFormat,
});

// console transport - colorized in dev, json in prod
const consoleTransport = new winston.transports.Console({
  format: env.NODE_ENV === 'production' ? prodFormat : devFormat,
});

const crashLog = (name: string) =>
  new DailyRotateFile({
    filename: path.join(logsDir, `${name}-%DATE%.log`),
    datePattern: 'YYYY-MM-DD',
    maxSize: '20m',
    maxFiles: '30d',
    zippedArchive: true,
  });

/**
 * A running process logs uncaught errors and rejections and carries on. Under Node's test runner
 * they must fail the run instead: caught here, a test file that could not load "passed" with no tests.
 */
const crashHandlers = process.env.NODE_TEST_CONTEXT
  ? {}
  : { exceptionHandlers: [crashLog('exceptions')], rejectionHandlers: [crashLog('rejections')] };

// main logger instance
export const logger = winston.createLogger({
  level: env.LOG_LEVEL || 'info',
  defaultMeta: { 
    service: 'ecommerce-backend',
    environment: env.NODE_ENV,
    hostname: process.env.HOSTNAME || 'unknown',
  },
  transports: [
    consoleTransport,
    errorFileTransport,
    combinedFileTransport,
    appFileTransport,
  ],
  ...crashHandlers,
  exitOnError: false,
});

/** Walk error.cause until the deepest Error (e.g. AWS AccessDenied under AppError). */
export function unwrapRootError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  let current: Error = error;
  while (current.cause instanceof Error) {
    current = current.cause;
  }
  return current;
}

// Helper function to log errors with full context (including error.cause chain).
function serializeErrorForLog(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const entry: Record<string, unknown> = {
    name: error.name,
    message: error.message,
    stack: error.stack,
  };
  if (error.cause !== undefined) {
    entry.cause = serializeErrorForLog(error.cause);
  }
  return entry;
}

export const logError = (message: string, error: unknown, meta?: Record<string, unknown>) =>
  logger.error(message, {
    error: serializeErrorForLog(error),
    ...meta,
  });

// Log rotation events for monitoring
errorFileTransport.on('rotate', (oldFilename, newFilename) => {
  logger.info('Error log rotated', { oldFilename, newFilename });
});

combinedFileTransport.on('rotate', (oldFilename, newFilename) => {
  logger.info('Combined log rotated', { oldFilename, newFilename });
});

// Log when logger is initialized
logger.info('Logger initialized', {
  level: env.LOG_LEVEL || 'info',
  environment: env.NODE_ENV,
  logsDirectory: logsDir,
});
