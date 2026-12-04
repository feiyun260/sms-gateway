import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../config/env.ts';
import { clientError } from '../utils/app-error.ts';
import { resolveClientIp } from '../utils/ip.ts';
import type { Logger } from '../utils/logger.ts';
import { constantTimeStringEqual } from '../utils/signature.ts';
import { identifierSchema } from '../utils/validation.ts';

export interface RequestContext {
  Bindings: {
    incoming?: {
      socket: { remoteAddress?: string };
      headers?: IncomingHttpHeaders;
      rawHeaders?: string[];
    };
  };
  Variables: {
    requestId: string;
    clientIp: string | null;
    messageRoute?: string;
    compatibility?: boolean;
    appId?: string;
    protocol?: 'standard' | 'legacy_v1';
  };
}

export function requestContext(
  env: AppEnv,
  logger: Logger,
  clock: () => number,
): MiddlewareHandler<RequestContext> {
  return async (context, next) => {
    const started = clock();
    const parsedId = identifierSchema.safeParse(context.req.header('X-Request-Id'));
    const requestId = parsedId.success ? parsedId.data : randomUUID();
    context.set('requestId', requestId);
    context.header('X-Request-Id', requestId);
    const { method, path } = context.req;
    const route =
      method === 'POST' && path === '/api/v1/messages/send'
        ? path
        : method === 'GET' && /^\/api\/v1\/messages\/[^/]+$/.test(path)
          ? '/api/v1/messages/:requestId'
          : undefined;
    if (route) {
      context.set('messageRoute', route);
      context.set(
        'compatibility',
        env.LEGACY_V1_COMPAT_APP_IDS.length > 0 && context.req.header('X-Gateway-Protocol') !== 'v2',
      );
    }
    const incoming = context.env?.incoming;
    const remoteAddress = incoming?.socket.remoteAddress;
    const health = method === 'GET' && path === '/healthz';
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress ?? '');
    if (env.TRUST_PROXY && (env.PROXY_SHARED_SECRET || env.NODE_ENV === 'production') && !(health && loopback)) {
      const header = 'x-internal-proxy-secret';
      const value = incoming?.headers?.[header];
      const duplicates = incoming?.rawHeaders?.filter(
        (name, i) => i % 2 === 0 && name.toLowerCase() === header,
      ).length;
      if (
        !env.PROXY_SHARED_SECRET ||
        !loopback ||
        typeof value !== 'string' ||
        value.includes(',') ||
        (duplicates !== undefined && duplicates !== 1) ||
        !constantTimeStringEqual(value, env.PROXY_SHARED_SECRET)
      ) {
        throw clientError(403, 'PROXY_AUTH_REQUIRED', 'Trusted proxy authentication required');
      }
    }
    context.set(
      'clientIp',
      resolveClientIp({
        trustProxy: env.TRUST_PROXY && !health,
        remoteAddress,
        forwardedFor: context.req.header('X-Forwarded-For'),
      }),
    );
    await next();
    if (route && context.res.status < 400 && context.get('protocol'))
      logger('info', 'protocol_usage', {
        appId: context.get('appId'),
        route,
        protocol: context.get('protocol'),
        outcome: 'success',
      });
    logger('info', 'http_access', {
      requestId,
      method,
      route: context.req.routePath,
      status: context.res.status,
      durationMs: clock() - started,
    });
  };
}
