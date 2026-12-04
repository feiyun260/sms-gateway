import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { loadEnv } from './config/env.ts';
import { assertRuntimeSafety } from './config/runtime-guards.ts';
import { createRepositories } from './repositories/index.ts';

const env = loadEnv();
assertRuntimeSafety(env);
const storage = await createRepositories(env);
if (env.NODE_ENV === 'production') {
  try {
    const templates = await storage.repositories.templateRepository.listAll();
    assertRuntimeSafety(
      env,
      templates.some((t) => t.status === 1 && t.signatureMode !== 'keep' && !t.signName.trim()),
    );
  } catch (error) {
    await storage.close();
    throw error;
  }
}
const app = createApp({ env, repositories: storage.repositories });
const server = serve({
  fetch: (request, bindings) => app.fetch(request, bindings),
  hostname: env.HOST,
  port: env.PORT,
});
app.pullCoordinator.start();
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  const closed = new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  app.pullCoordinator.stop();
  let timer: NodeJS.Timeout;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), 35000);
  });
  void Promise.race([
    Promise.all([closed, app.pullCoordinator.waitForIdle(35000)]).then(([, idle]) => idle),
    deadline,
  ])
    .then(async (complete) => {
      if (!complete) {
        console.error('INCOMPLETE_DRAIN');
        process.exitCode = 1;
        process.exit(1);
      }
      await storage.close();
    })
    .catch(() => {
      console.error('INCOMPLETE_DRAIN');
      process.exitCode = 1;
    })
    .finally(() => clearTimeout(timer));
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.on('error', () => {
  console.error('HTTP server failed');
  process.exitCode = 1;
  stop();
});
