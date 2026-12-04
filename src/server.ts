import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { loadEnv } from './config/env.ts';
import { assertRuntimeSafety } from './config/runtime-guards.ts';
import { createRepositories } from './repositories/index.ts';

const env = loadEnv();
assertRuntimeSafety(env);
const storage = await createRepositories(env);
const app = createApp({ env, repositories: storage.repositories });

const server = serve({
  fetch: (request, bindings) => app.fetch(request, bindings),
  hostname: env.HOST,
  port: env.PORT,
});

let shutdown: Promise<void> | undefined;
function stop(): void {
  shutdown ??= new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }).catch((error: unknown) => {
    console.error('HTTP shutdown failed', error);
    process.exitCode = 1;
  }).finally(storage.close).catch((error: unknown) => {
    console.error('Database shutdown failed', error);
    process.exitCode = 1;
  });
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.on('error', (error) => {
  console.error('HTTP server failed', error);
  process.exitCode = 1;
  stop();
});
