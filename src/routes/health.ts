import { Hono } from 'hono';
import type { RequestContext } from '../middlewares/request-context.ts';

export function healthRoutes<T extends Record<string, unknown>>(status: () => T) {
  const router = new Hono<RequestContext>();
  router.get('/healthz', (context) => context.json({ ok: true, status: 'ok', ...status() }));
  return router;
}
