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
    const route = context.get('messageRoute');
    if (route) logger('info', 'protocol_usage', { appId: context.get('appId') ?? null, route, protocol: context.get('protocol') ?? 'unauthenticated_error', outcome: 'fail' });
    const compat = context.get('compatibility');
    const aliases: Record<string,string> = { TIMESTAMP_OUT_OF_WINDOW: 'TIMESTAMP_EXPIRED', INVALID_TEMPLATE_VARIABLES: 'TEMPLATE_VARS_INVALID', UNAUTHORIZED: 'SIGNATURE_INVALID' };
    return context.json({
      ok: false,
      ...(compat ? { success: false } : {}),
      code: (compat && aliases[code]) || code,
      message: error instanceof AppError && statusCode >= 500 && !appError.failureClass
        ? 'An internal error occurred' : message,
      requestId,
      retryable,
      action,
      retryAfterSeconds,
      data,
    }, compat && code === 'TIMESTAMP_OUT_OF_WINDOW' ? 400 : statusCode as ContentfulStatusCode);
  };
}
