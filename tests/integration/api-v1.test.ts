import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../../src/app.ts';
import { DeliveryReportService } from '../../src/services/delivery-report-service.ts';
import { ProviderHealthGate } from '../../src/services/provider-health-gate.ts';
import { loadEnv } from '../../src/config/env.ts';
import { MockSmsProvider } from '../../src/providers/mock/adapter.ts';
import { ProviderRegistry } from '../../src/providers/registry.ts';
import type { ProviderSubmitInput } from '../../src/providers/types.ts';
import { createRepositories } from '../../src/repositories/index.ts';
import { signMessageQuery, signMessageRequest } from '../../src/utils/signature.ts';

const sendPath = '/api/v1/messages/send';
const mobile = '13800138000';
const key = 'demo-secret-replace-in-prod';
const now = Date.UTC(2035, 0, 1);
const timestamp = now / 1000;
const headers = { 'content-type': 'application/json', 'x-forwarded-for': '::ffff:127.0.0.1' };

async function fixture(settings: NodeJS.ProcessEnv = {}, provider = new MockSmsProvider()) {
  const env = loadEnv({ NODE_ENV: 'test', STORAGE_DRIVER: 'memory', TRUST_PROXY: 'true', ...settings });
  const { repositories } = await createRepositories(env);
  const registry = new ProviderRegistry().register(provider);
  const health = new ProviderHealthGate(env.CIRCUIT_BREAKER_FAILURE_THRESHOLD, env.CIRCUIT_BREAKER_OPEN_MS, () => now);
  const app = createApp({ env, repositories, providerRegistry: registry, clock: () => now, healthGate: health });
  let nonce = 0;
  const payload = (overrides: Partial<{
    appId: string;
    timestamp: number;
    nonce: string;
    requestId: string;
    templateCode: string;
    mobile: string;
    vars: Record<string, string>;
    provider: string;
  }> = {}) => {
    const input = {
      appId: 'demo-app', timestamp, nonce: `nonce-${++nonce}`.padEnd(10, 'x'),
      requestId: 'example-request', templateCode: 'LOGIN_CODE', mobile, vars: { code: '0000' },
      ...overrides,
    };
    return { ...input, signature: signMessageRequest(input, key) };
  };
  const send = async (body: unknown = payload(), requestHeaders = headers) => app.request(sendPath, {
    method: 'POST', headers: requestHeaders, body: JSON.stringify(body),
  });
  const query = (appId = 'demo-app') => {
    const requestId = 'example-request';
    const input = { appId, timestamp, nonce: `query-nonce-${++nonce}`, requestId };
    return app.request(`/api/v1/messages/${requestId}`, {
      headers: {
        ...headers,
        'x-app-id': appId,
        'x-timestamp': String(timestamp),
        'x-nonce': input.nonce,
        'x-signature': signMessageQuery(input, key),
      },
    });
  };
  return { app, repositories, payload, send, query, registry, health };
}

test('signed send renders and persists request, attempt and provider audit', async () => {
  const { send, repositories } = await fixture();
  const response = await send();
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.data.status, 'accepted');
  const row = await repositories.requestRepository.findByRequestId('example-request');
  assert.equal(row?.renderedContent, 'Your verification code is 0000');
  assert.equal(row?.sourceIp, '127.0.0.1');
  assert.equal(row?.providerRequestId, body.data.providerRequestId);
  const attempts = await repositories.attemptRepository.findByRequestId('example-request');
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].resultStatus, 'accepted');
  const logs = await repositories.providerResponseLogRepository.findByRequestId('example-request');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].httpStatus, 200);
});

test('accepted provider submission remains accepted when attempt audit persistence fails', async () => {
  const provider = new MockSmsProvider();
  const env = loadEnv({ NODE_ENV: 'test', STORAGE_DRIVER: 'memory', TRUST_PROXY: 'true' });
  const { repositories } = await createRepositories(env);
  const originalCreate = repositories.attemptRepository.create;
  const originalError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  repositories.attemptRepository.create = async () => { throw new Error('audit failed with OTP-SENSITIVE-9911'); };
  try {
    const registry = new ProviderRegistry().register(provider);
    const app = createApp({ env, repositories, providerRegistry: registry, clock: () => now });
    const input = {
      appId: 'demo-app', timestamp, nonce: 'audit-failure-nonce', requestId: 'audit-failure-request',
      templateCode: 'LOGIN_CODE', mobile, vars: { code: '0000' },
    };
    const response = await app.request(sendPath, {
      method: 'POST', headers, body: JSON.stringify({ ...input, signature: signMessageRequest(input, key) }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).code, 'ACCEPTED');
    assert.equal((await repositories.requestRepository.findByRequestId(input.requestId))?.status, 'accepted');
    assert.equal(logged.length, 1);
    assert.ok(!logged[0].includes('OTP-SENSITIVE-9911'));
    assert.ok(logged[0].includes('message_audit_persistence_failed'));
  } finally {
    console.error = originalError;
    repositories.attemptRepository.create = originalCreate;
  }
});

test('China +86 mobile numbers pass domestic-only providers but other international numbers fail', async () => {
  class DomesticOnlyProvider extends MockSmsProvider {
    override readonly capabilities = {
      supportsQuery: false,
      supportsDeliveryWebhook: true,
      supportsDeliveryPull: true,
      supportsInternational: false,
    };
  }
  const { send, repositories } = await fixture({}, new DomesticOnlyProvider());
  const domestic = await send(undefined, headers);
  assert.equal(domestic.status, 200);
  const internationalInput = {
    appId: 'demo-app', timestamp, nonce: 'international-nonce', requestId: 'international-request',
    templateCode: 'LOGIN_CODE', mobile: '+12025550100', vars: { code: '0000' },
  };
  const international = await send({ ...internationalInput, signature: signMessageRequest(internationalInput, key) });
  assert.equal(international.status, 400);
  assert.equal((await international.json()).code, 'INTERNATIONAL_NOT_SUPPORTED');
  assert.equal((await repositories.requestRepository.findByRequestId('international-request'))?.status, 'rejected');
});

test('authentication rejects malformed input, non-allowlisted IP, expired timestamps and replay', async () => {
  const { payload, send } = await fixture();
  const invalid = await send({});
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, 'INVALID_REQUEST');
  assert.equal((await send(payload(), { ...headers, 'x-forwarded-for': '192.0.2.8' })).status, 403);
  assert.equal((await send(payload({ timestamp: timestamp - 301 }))).status, 401);
  const legitimate = payload();
  assert.equal((await send({ ...legitimate, signature: '0'.repeat(64) })).status, 401);
  assert.equal((await send(legitimate)).status, 200);
  const replay = await send(legitimate);
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).code, 'NONCE_REPLAYED');
});

test('an unsigned extra variable is rejected rather than silently removed by JSON validation', async () => {
  const { payload, send } = await fixture();
  const signed = payload();
  const vars: unknown = JSON.parse('{"code":"0000","__proto__":"extra"}');
  assert.equal((await send({ ...signed, vars })).status, 400);
  assert.equal((await send(signed)).status, 200);
});

test('fresh authenticated retries replay accepted results while conflicting bodies fail', async () => {
  const { payload, send, repositories } = await fixture();
  const original = await send();
  const originalBody = await original.json();
  assert.equal(original.status, 200);
  const retry = await send();
  assert.equal(retry.status, 200);
  assert.deepEqual((await retry.json()).data, originalBody.data);
  const forged = await send({ ...payload(), signature: '0'.repeat(64) });
  assert.equal(forged.status, 401);
  const conflict = await send(payload({ vars: { code: '9999' } }));
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, 'REQUEST_DUPLICATED');
  const unknownTemplate = await send(payload({ templateCode: 'UNKNOWN_TEMPLATE' }));
  assert.equal(unknownTemplate.status, 409);
  assert.equal((await unknownTemplate.json()).code, 'REQUEST_DUPLICATED');
  assert.equal((await repositories.attemptRepository.findByRequestId('example-request')).length, 1);
});

test('accepted idempotent replay bypasses a later manual channel pause', async () => {
  const { send, payload, health, repositories } = await fixture();
  assert.equal((await send()).status, 200);
  health.setPaused('mock', true);
  const replay = await send();
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).code, 'ACCEPTED');
  assert.equal((await send(payload({ requestId: 'new-after-pause' }))).status, 503);
  assert.equal((await repositories.attemptRepository.findByRequestId('example-request')).length, 1);
});

test('concurrent requests converge to one submission with a pending replay', async () => {
  const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
  const { promise: release, resolve: finish } = Promise.withResolvers<void>();
  class DelayedProvider extends MockSmsProvider {
    override async submit(input: ProviderSubmitInput) {
      markStarted();
      await release;
      return super.submit(input);
    }
  }
  const { send, repositories } = await fixture({}, new DelayedProvider());
  const original = send();
  await Promise.race([
    started,
    original.then((result) => assert.fail(`send finished before submission: ${result.status}`)),
  ]);
  try {
    const retry = await send();
    assert.equal(retry.status, 202);
    assert.equal((await retry.json()).data.status, 'received');
  } finally {
    finish();
  }
  assert.equal((await original).status, 200);
  assert.equal((await repositories.attemptRepository.findByRequestId('example-request')).length, 1);
});

test('two simultaneous new sends with the same ID reconcile the unique constraint', async () => {
  const { send, repositories } = await fixture();
  const [a, b] = await Promise.all([send(), send()]);
  assert.ok(a.status === 200 || b.status === 200);
  for (const response of [a, b]) {
    assert.ok([200, 202].includes(response.status));
  }
  assert.equal((await repositories.attemptRepository.findByRequestId('example-request')).length, 1);
});

test('a pulled mock receipt is persisted and the queue drains', async () => {
  const { send, query, repositories, registry } = await fixture();
  assert.equal((await send()).status, 200);
  const delivery = new DeliveryReportService(repositories, registry);
  assert.deepEqual(await delivery.pullFromProvider('mock', 1), { received: 1, upserted: 1, unmatched: 0 });
  assert.equal((await (await query()).json()).data.delivery.deliveryStatus, 'delivered');
  assert.deepEqual(await delivery.pullFromProvider('mock'), { received: 0, upserted: 0, unmatched: 0 });
});

test('template rejection is persisted without contacting the provider and replays as a previous failure', async () => {
  const { payload, send, repositories } = await fixture({ CIRCUIT_BREAKER_FAILURE_THRESHOLD: '1' });
  const invalid = { vars: {} };
  const first = await send(payload(invalid));
  assert.equal(first.status, 400);
  assert.equal((await first.json()).code, 'INVALID_TEMPLATE_VARIABLES');
  const retry = await send(payload(invalid));
  assert.equal(retry.status, 409);
  const body = await retry.json();
  assert.equal(body.code, 'PREVIOUS_FAILURE');
  assert.equal(body.data.status, 'rejected');
  assert.deepEqual(await repositories.attemptRepository.findByRequestId('example-request'), []);
  assert.equal((await send(payload({ requestId: 'another-request' }))).status, 200);
});

test('delivery webhook persists matched reports; lookup requires authentication and isolates applications', async () => {
  const { app, send, query, repositories } = await fixture();
  await repositories.partnerRepository.create({
    appId: 'other-app', appName: 'Other Example', appSecret: key, defaultProvider: 'mock', status: 1, remark: null,
  });
  const sent = await send();
  assert.equal(sent.status, 200);
  const { data } = await sent.json();
  const webhook = await app.request('/api/v1/webhooks/delivery/mock', {
    method: 'POST', headers, body: JSON.stringify([{ providerRequestId: data.providerRequestId, phone: mobile,
      deliveryStatus: 'delivered' }]),
  });
  assert.equal(webhook.status, 200);
  assert.deepEqual((await webhook.json()).data, { received: 1, upserted: 1, unmatched: 0 });
  assert.equal((await app.request('/api/v1/messages/example-request')).status, 400);
  const own = await query();
  assert.equal(own.status, 200);
  assert.equal((await own.json()).data.delivery.deliveryStatus, 'delivered');
  assert.equal((await query('other-app')).status, 404);
});

test('IP limit uses Retry-After and blocks all API traffic from the same source', async () => {
  const { send } = await fixture({ IP_RATE_LIMIT_MAX: '1' });
  assert.equal((await send()).status, 200);
  const limited = await send();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  assert.equal((await limited.json()).code, 'RATE_LIMITED');
});

test('application limit applies to new messages but not authenticated idempotent replays', async () => {
  const { payload, send } = await fixture({ PARTNER_RATE_LIMIT_MAX: '1' });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  const limited = await send(payload({ requestId: 'second-request' }));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
});

test('permanent provider errors write audit before circuit blocks a second submission', async () => {
  const { payload, send, repositories } = await fixture({}, new MockSmsProvider({ outcome: 'balance' }));
  const failed = await send();
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).code, 'PROVIDER_BALANCE_EXHAUSTED');
  assert.equal((await repositories.requestRepository.findByRequestId('example-request'))?.status, 'submit_failed');
  assert.equal((await repositories.attemptRepository.findByRequestId('example-request')).length, 1);
  assert.equal((await repositories.providerResponseLogRepository.findByRequestId('example-request')).length, 1);
  const blocked = await send(payload({ requestId: 'second-request' }));
  assert.equal(blocked.status, 503);
  assert.equal((await blocked.json()).code, 'PROVIDER_CIRCUIT_OPEN');
  assert.equal(await repositories.requestRepository.findByRequestId('second-request'), undefined);
});

test('OpenAPI describes M2 endpoints and health preserves M1 fields', async () => {
  const { app } = await fixture();
  const health = await app.request('/healthz');
  assert.equal(health.status, 200);
  const status = await health.json();
  assert.equal(status.ok, true);
  assert.equal(status.status, 'ok');
  assert.equal(status.storageDriver, 'memory');
  assert.equal(status.defaultProvider, 'mock');
  assert.equal(status.providers[0].name, 'mock');
  assert.equal(status.circuitBreakers.mock.global.state, 'closed');
  const response = await app.request('/openapi.json');
  assert.equal(response.status, 200);
  const openapi = await response.json();
  assert.equal(openapi.openapi, '3.1.0');
  assert.ok(openapi.paths['/healthz'].get);
  assert.ok(openapi.paths[sendPath].post.requestBody);
  assert.ok(openapi.paths['/api/v1/messages/{requestId}'].get);
  assert.ok(openapi.paths['/api/v1/webhooks/delivery/{provider}'].post);
});
