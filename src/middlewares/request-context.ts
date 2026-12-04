import { randomUUID } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../config/env.ts';
import { resolveClientIp } from '../utils/ip.ts';
import type { Logger } from '../utils/logger.ts';
import { identifierSchema } from '../utils/validation.ts';

export interface RequestContext {
  Bindings: { incoming?: { socket: { remoteAddress?: string } } };
  Variables: { requestId: string; clientIp: string | null };
}

export function requestContext(env: AppEnv, logger: Logger, clock: () => number): MiddlewareHandler<RequestContext> {
  return async (context, next) => {
    const started = clock();
    const parsedId = identifierSchema.safeParse(context.req.header('X-Request-Id'));
    const requestId = parsedId.success ? parsedId.data : randomUUID();
    context.set('requestId', requestId);
    context.set('clientIp', resolveClientIp({
      trustProxy: env.TRUST_PROXY,
      remoteAddress: context.env?.incoming?.socket.remoteAddress,
      forwardedFor: context.req.header('X-Forwarded-For'),
    }));
    context.header('X-Request-Id', requestId);
    await next();
    logger('info', 'http_access', {
      requestId,
      method: context.req.method,
      route: context.req.routePath,
      status: context.res.status,
      durationMs: clock() - started,
    });
  };
}
