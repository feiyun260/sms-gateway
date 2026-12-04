import type { MiddlewareHandler } from 'hono';
import type { FixedWindowRateLimiter } from '../services/rate-limiter.ts';
import type { RequestContext } from './request-context.ts';

export function ipRateLimit(rate: FixedWindowRateLimiter): MiddlewareHandler<RequestContext> {
  return async (context, next) => {
    rate.consume(context.get('clientIp') ?? 'unknown');
    await next();
  };
}
