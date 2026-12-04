import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createApp } from '../../src/app.ts';
import { loadEnv } from '../../src/config/env.ts';
import { MockSmsProvider } from '../../src/providers/mock/adapter.ts';
import { ProviderRegistry } from '../../src/providers/registry.ts';
import { createMemoryRepositories } from '../../src/repositories/memory/index.ts';

test('trusted local administrator can hand over consumption, with durable preclaim and bounded drain', async () => {
  const shared = randomUUID(),
    password = randomUUID();
  const env = loadEnv({
    NODE_ENV: 'test',
    TRUST_PROXY: 'true',
    PROXY_SHARED_SECRET: shared,
    ADMIN_PASSWORD: password,
    ADMIN_SESSION_SECRET: randomUUID(),
  });
  const repositories = createMemoryRepositories({ seed: true });
  const provider = new MockSmsProvider();
  let calls = 0;
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  provider.pullDeliveryReports = async () => {
    calls++;
    started.resolve();
    await release.promise;
    return [];
  };
  const app = createApp({
    env,
    repositories,
    providerRegistry: new ProviderRegistry().register(provider),
  });
  const bindings = {
    incoming: {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-internal-proxy-secret': shared },
    },
  };
  let cookie = '';
  const post = (path: string, body: object) =>
    app.request(
      '/api/admin/' + path,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Origin: 'http://localhost',
          Cookie: cookie,
        },
        body: JSON.stringify(body),
      },
      bindings,
    );
  const login = await post('auth/login', {
    username: env.ADMIN_USERNAME,
    password,
  });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie')!.split(';')[0];
  const path = 'providers/mock/';
  const pull = () => post(path + 'pull-reports', {});
  const control = (enabled: boolean) => post(path + 'pull-control', { enabled, minIntervalMs: 30000 });
  const ready = await app.request('/api/admin/readiness', { headers: { Cookie: cookie } }, bindings);
  assert.equal(ready.status, 200);
  const { data } = await ready.json();
  assert.equal(data.partnerCount, 1);
  assert.equal(data.templateCount, 2);
  assert.match(data.configSha256, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(data).includes('demo-secret'));
  assert.equal((await (await pull()).json()).code, 'PULL_CONSUMER_DISABLED');
  assert.equal((await control(true)).status, 200);
  const pending = pull();
  await started.promise;
  assert.ok((await repositories.pullStateRepository.list())[0].lastPulledAt);
  assert.equal((await (await pull()).json()).code, 'PULL_IN_PROGRESS');
  assert.equal(await app.pullCoordinator.waitForIdle(1), false);
  release.resolve();
  assert.equal((await pending).status, 200);
  assert.equal(await app.pullCoordinator.waitForIdle(100), true);
  const cooldown = await pull();
  assert.equal(cooldown.status, 429);
  assert.equal((await cooldown.json()).code, 'PULL_COOLDOWN_ACTIVE');
  assert.equal(calls, 1);
  await control(false);
  assert.equal((await (await pull()).json()).code, 'PULL_CONSUMER_DISABLED');
});
