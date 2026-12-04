import type { ErrorHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { AppError, clientError, toAppError } from '../utils/app-error.ts';
import type { Logger } from '../utils/logger.ts';
import type { RequestContext } from './request-context.ts';

export function errorHandler(logger: Logger): ErrorHandler<RequestContext> {
  return (error, context) => {
    const appError = error instanceof z.ZodError
      ? clientError(400, 'INVALID_REQUEST', 'Request fields are missing or invalid')
      : toAppError(error);
    const { statusCode, code, message, action, retryable, retryAfterSeconds, data } = appError;
    const requestId = context.get('requestId');
    if (statusCode >= 500) {
      logger('error', 'http_error', { requestId, code, statusCode, failureClass: appError.failureClass });
    }
    if (retryAfterSeconds !== undefined) {
      context.header('Retry-After', String(retryAfterSeconds));
    }
    return context.json({
      ok: false,
      code,
      message: error instanceof AppError && statusCode >= 500 && !appError.failureClass
        ? 'An internal error occurred' : message,
      requestId,
      retryable,
      action,
      retryAfterSeconds,
      data,
    }, statusCode as ContentfulStatusCode);
  };
}
