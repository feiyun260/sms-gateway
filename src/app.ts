import { Hono } from 'hono';
import type { AppEnv } from './config/env.ts';
import type { GatewayRepositories } from './repositories/types.ts';

interface AppOptions {
  env: AppEnv;
  repositories: GatewayRepositories;
}

export function createApp({ env }: AppOptions): Hono {
  const app = new Hono();
  app.get('/healthz', (context) => context.json({
    ok: true,
    status: 'ok',
    storageDriver: env.STORAGE_DRIVER,
    defaultProvider: env.SMS_PROVIDER,
  }));
  return app;
}
