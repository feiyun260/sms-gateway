import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../../src/app.ts';
import { loadEnv } from '../../src/config/env.ts';
import { assertRuntimeSafety } from '../../src/config/runtime-guards.ts';
import { createProviderRegistryFromEnv } from '../../src/providers/factory.ts';
import { computeTwilioSignature } from '../../src/providers/twilio/adapter.ts';
import { createRepositories } from '../../src/repositories/index.ts';

const webhookConfig = JSON.stringify({ url: 'https://example.invalid/sms', bodyTemplate: { to: '{{mobile}}' } });
const allChannels = {
  IT1688_USERNAME: 'fixture-user', IT1688_PASSWORD: 'fixture-password', SMS_DEFAULT_SIGN_NAME:'Fixture',
  ALIYUN_ACCESS_KEY_ID: 'fixture-id', ALIYUN_ACCESS_KEY_SECRET: 'fixture-secret', ALIYUN_SIGN_NAME: 'Fixture',
  TENCENT_SECRET_ID: 'fixture-id', TENCENT_SECRET_KEY: 'fixture-secret',
  TENCENT_SMS_SDK_APP_ID: 'fixture-app', TENCENT_REGION: 'fixture-region',
  HUAWEI_APP_KEY: 'fixture-id', HUAWEI_APP_SECRET: 'fixture-secret', HUAWEI_SENDER: 'fixture-sender',
  HUAWEI_ENDPOINT: 'https://example.invalid/huawei',
  YUNPIAN_API_KEY: 'fixture-key', CHUANGLAN_ACCOUNT: 'fixture-account', CHUANGLAN_PASSWORD: 'fixture-password',
  TWILIO_ACCOUNT_SID: 'fixture-sid', TWILIO_AUTH_TOKEN: 'fixture-token', TWILIO_FROM: 'fixture-from',
  AWS_SNS_REGION: 'fixture-region', AWS_SNS_ACCESS_KEY_ID: 'fixture-id', AWS_SNS_SECRET_ACCESS_KEY: 'fixture-secret',
  VONAGE_API_KEY: 'fixture-id', VONAGE_API_SECRET: 'fixture-secret', VONAGE_FROM: 'Fixture',
  WEBHOOK_CONFIG_JSON: webhookConfig,
};

const production = {
  NODE_ENV: 'production',
  SMS_PROVIDER: 'aliyun',
  ADMIN_PASSWORD: 'fixture-password-only',
  ADMIN_SESSION_SECRET: 'fixture-session-value-not-for-deployment',
};

async function fixture(settings: NodeJS.ProcessEnv = {}) {
  const env = loadEnv({ NODE_ENV: 'test', STORAGE_DRIVER: 'memory', SEED_DEMO_DATA: 'true', ...settings });
  const { repositories } = await createRepositories(env);
  const app = createApp({ env, repositories });
  return { app, repositories };
}

test('the factory wires all eleven fully configured channels into the default app registry', async () => {
  const settings = { ...allChannels, SMS_PROVIDER: 'aliyun' };
  const registry = createProviderRegistryFromEnv(loadEnv(settings));
  assert.deepEqual(registry.list().map(({ name }) => name).sort(), [
    'aliyun', 'aws-sns', 'chuanglan', 'huawei', 'it1688', 'mock', 'tencent', 'twilio', 'vonage', 'webhook', 'yunpian',
  ]);
  const { app } = await fixture(settings);
  const { providers, defaultProvider } = await (await app.request('/healthz')).json();
  assert.equal(defaultProvider, 'aliyun');
  assert.deepEqual(providers, registry.list());
});

test('the factory omits mock in production unless it is explicitly requested', () => {
  const env = loadEnv({ ...allChannels, ...production });
  const names = (includeMock?: boolean) => createProviderRegistryFromEnv(env, { includeMock })
    .list().map(({ name }) => name);
  assert.equal(names().length, 10);
  assert.ok(!names().includes('mock'));
  assert.ok(names(true).includes('mock'));
});

test('missing default credentials name the variables and do not fall back', async () => {
  await assert.rejects(fixture({ SMS_PROVIDER: 'tencent', TENCENT_SECRET_ID: 'fixture-id' }),
    /tencent.*TENCENT_SECRET_KEY.*TENCENT_SMS_SDK_APP_ID.*TENCENT_REGION/);
});

test('partial non-default channels are not registered', async () => {
  const { app } = await fixture({ ALIYUN_ACCESS_KEY_ID: 'fixture-id' });
  const { providers } = await (await app.request('/healthz')).json();
  assert.equal(providers.length, 1);
  assert.equal(providers[0].name, 'mock');
});

test('Twilio supports either sender option and requires at least one', async () => {
  const settings = { SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'fixture-sid', TWILIO_AUTH_TOKEN: 'fixture-token' };
  await assert.rejects(fixture(settings), /TWILIO_FROM or TWILIO_MESSAGING_SERVICE_SID/);
  await fixture({ ...settings, TWILIO_MESSAGING_SERVICE_SID: 'fixture-service' });
});

test('production rejects missing and placeholder default credentials', () => {
  assert.throws(() => assertRuntimeSafety(loadEnv(production)), /ALIYUN_ACCESS_KEY_ID.*ALIYUN_ACCESS_KEY_SECRET/);
  assert.throws(() => assertRuntimeSafety(loadEnv({
    ...allChannels, ...production, ALIYUN_ACCESS_KEY_SECRET: ' Replace_Me ',
  })), /ALIYUN_ACCESS_KEY_SECRET/);
  assert.doesNotThrow(() => assertRuntimeSafety(loadEnv({ ...allChannels, ...production })));
});

test('production endpoint validation requires HTTPS while non-production allows HTTP', () => {
  const httpWebhook = JSON.stringify({ url: 'http://example.invalid/sms', bodyTemplate: { to: '{{mobile}}' } });
  for (const envKey of ['ALIYUN_ENDPOINT', 'TENCENT_ENDPOINT', 'HUAWEI_ENDPOINT', 'YUNPIAN_ENDPOINT',
    'CHUANGLAN_ENDPOINT', 'TWILIO_ENDPOINT', 'TWILIO_WEBHOOK_URL', 'AWS_SNS_ENDPOINT', 'VONAGE_ENDPOINT']) {
    assert.throws(() => assertRuntimeSafety(loadEnv({ ...allChannels, ...production, [envKey]: 'http://example.invalid/api' })), /HTTPS/);
    assert.doesNotThrow(() => assertRuntimeSafety(loadEnv({ ...allChannels, ...production, [envKey]: 'https://example.invalid/api' })));
    assert.doesNotThrow(() => assertRuntimeSafety(loadEnv({ ...allChannels, ...production, NODE_ENV: 'test', [envKey]: 'http://example.invalid/api' })));
  }
  assert.throws(() => assertRuntimeSafety(loadEnv({ ...allChannels, ...production, SMS_PROVIDER: 'webhook', WEBHOOK_CONFIG_JSON: httpWebhook })), /HTTPS/);
  assert.doesNotThrow(() => assertRuntimeSafety(loadEnv({ ...allChannels, ...production, SMS_PROVIDER: 'webhook' })));
  assert.doesNotThrow(() => assertRuntimeSafety(loadEnv({ ...allChannels, ...production, NODE_ENV: 'test', WEBHOOK_CONFIG_JSON: httpWebhook })));
});

test('the default webhook rejects malformed and structurally invalid config without echoing it', async () => {
  for (const WEBHOOK_CONFIG_JSON of ['not-json-private-value', '{"url":"https://example.invalid"}']) {
    await assert.rejects(fixture({ SMS_PROVIDER: 'webhook', WEBHOOK_CONFIG_JSON }), (error: Error) => {
      assert.match(error.message, /WEBHOOK_CONFIG_JSON/);
      assert.ok(!error.message.includes(WEBHOOK_CONFIG_JSON));
      return true;
    });
  }
});

async function withRequest(provider: string, mobile: string, settings: NodeJS.ProcessEnv = {}) {
  const { app, repositories } = await fixture({ ...allChannels, ...settings });
  await repositories.requestRepository.create({
    requestId: 'fixture-request', partnerId: 1, appId: 'demo-app', templateCode: 'LOGIN_CODE',
    mobile, mobileMasked: 'masked', varsJson: {}, renderedContent: null, status: 'accepted',
    providerName: provider, providerRequestId: 'fixture-id', requestHash: null, sourceIp: null,
    errorCode: null, errorMessage: null, acceptedAt: null,
  });
  return { app, repositories, path: `/api/v1/webhooks/delivery/${provider}` };
}

const formCallbacks: { provider: string; mobile: string; body: Record<string, string> }[] = [
  {
    provider: 'yunpian', mobile: '+8613800138000',
    body: { sms_status: JSON.stringify([{ sid: 'fixture-id', mobile: '13800138000', report_status: 'SUCCESS' }]) },
  },
  {
    provider: 'huawei', mobile: '13800138000',
    body: { smsMsgId: 'fixture-id', to: '8613800138000', status: 'DELIVRD' },
  },
  {
    provider: 'twilio', mobile: '+12025550123',
    body: { MessageSid: 'fixture-id', To: '1202 555-0123', MessageStatus: 'delivered' },
  },
];

for (const { provider, mobile, body } of formCallbacks) {
  test(`${provider} form callback links equivalent numbers to the original request`, async () => {
    const { app, repositories, path } = await withRequest(provider, mobile);
    const response = await app.request(path, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: new URLSearchParams(body),
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data, { received: 1, upserted: 1, unmatched: 0 });
    const report = await repositories.deliveryReportRepository.findByProviderRequestId(provider, 'fixture-id');
    assert.equal(report?.requestId, 'fixture-request');
    assert.equal(report?.deliveryStatus, 'delivered');
  });
}

test('a different number cannot claim a receipt with a matching provider ID', async () => {
  const { app, path } = await withRequest('mock', '13800138000');
  for (const phone of ['+8613800138001', '+13800138000']) {
    const response = await app.request(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ providerRequestId: 'fixture-id', phone, deliveryStatus: 'delivered' }]),
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data, { received: 1, upserted: 0, unmatched: 1 });
  }
});

test('configured delivery token accepts the header or query and rejects missing or wrong tokens', async () => {
  const secret = 'fixture-webhook-token';
  const { app } = await fixture({ DELIVERY_WEBHOOK_SECRET: secret });
  const path = '/api/v1/webhooks/delivery/mock';
  for (const [query, token] of [['', ''], ['', 'wrong'], ['?token=wrong', '']]) {
    const response = await app.request(path + query, {
      method: 'POST', headers: token ? { 'x-webhook-token': token } : {}, body: 'not even JSON',
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, 'INVALID_WEBHOOK_TOKEN');
  }
  for (const [query, token] of [['', secret], [`?token=${secret}`, '']]) {
    const response = await app.request(path + query, {
      method: 'POST', headers: token ? { 'x-webhook-token': token } : {}, body: '[]',
    });
    assert.equal(response.status, 200);
  }
});

test('production delivery callbacks require gateway auth except Twilio with signature configuration', async () => {
  const productionSettings = { ...allChannels, ...production, SMS_PROVIDER: 'aliyun', SEED_DEMO_DATA: 'true' };
  const { app, repositories } = await fixture(productionSettings);
  const request = await repositories.requestRepository.create({
    requestId: 'fixture-prod', partnerId: 1, appId: 'demo-app', templateCode: 'LOGIN_CODE', mobile: '13800138000',
    mobileMasked: 'masked', varsJson: {}, renderedContent: null, status: 'accepted', providerName: 'aliyun',
    providerRequestId: 'fixture-prod-id', requestHash: null, sourceIp: null, errorCode: null, errorMessage: null,
    acceptedAt: null,
  });
  const denied = await app.request('/api/v1/webhooks/delivery/aliyun', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify([{ providerRequestId: 'fixture-prod-id', phone: '13800138000', deliveryStatus: 'delivered' }]),
  });
  assert.equal(denied.status, 503);
  assert.equal((await denied.json()).code, 'WEBHOOK_AUTH_REQUIRED');
  assert.equal(await repositories.deliveryReportRepository.findLatestByRequestId(request.requestId), undefined);

  const authorized = await fixture({ ...productionSettings, DELIVERY_WEBHOOK_SECRET: 'fixture-delivery-secret' });
  const authorizedRow = await authorized.repositories.requestRepository.create({
    requestId: 'fixture-authorized', partnerId: 1, appId: 'demo-app', templateCode: 'LOGIN_CODE', mobile: '13800138000',
    mobileMasked: 'masked', varsJson: {}, renderedContent: null, status: 'accepted', providerName: 'yunpian',
    providerRequestId: 'fixture-authorized-id', requestHash: null, sourceIp: null, errorCode: null, errorMessage: null,
    acceptedAt: null,
  });
  const allowed = await authorized.app.request('/api/v1/webhooks/delivery/yunpian', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-webhook-token': 'fixture-delivery-secret' },
    body: new URLSearchParams({ sms_status: JSON.stringify([{ sid: 'fixture-authorized-id', mobile: '13800138000', report_status: 'SUCCESS' }]) }),
  });
  assert.equal(allowed.status, 200);
  assert.equal((await authorized.repositories.deliveryReportRepository.findLatestByRequestId(authorizedRow.requestId))?.deliveryStatus, 'delivered');

  const twilioEnv = { ...allChannels, ...production, SMS_PROVIDER: 'twilio', TWILIO_WEBHOOK_URL: 'https://example.invalid/api/v1/webhooks/delivery/twilio' };
  const twilio = await fixture(twilioEnv);
  const twilioRow = await twilio.repositories.requestRepository.create({
    requestId: 'fixture-twilio', partnerId: 1, appId: 'demo-app', templateCode: 'LOGIN_CODE', mobile: '+12025550123',
    mobileMasked: 'masked', varsJson: {}, renderedContent: null, status: 'accepted', providerName: 'twilio',
    providerRequestId: 'SM-fixture', requestHash: null, sourceIp: null, errorCode: null, errorMessage: null, acceptedAt: null,
  });
  const params = { MessageSid: 'SM-fixture', To: '+12025550123', MessageStatus: 'delivered' };
  const signature = computeTwilioSignature(allChannels.TWILIO_AUTH_TOKEN, twilioEnv.TWILIO_WEBHOOK_URL, params);
  const callback = await twilio.app.request('/api/v1/webhooks/delivery/twilio', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signature },
    body: new URLSearchParams(params),
  });
  assert.equal(callback.status, 200);
  assert.equal((await twilio.repositories.deliveryReportRepository.findLatestByRequestId(twilioRow.requestId))?.deliveryStatus, 'delivered');
});

test('Twilio still verifies its signature when the gateway token is configured', async () => {
  const webhookUrl = 'https://example.invalid/api/v1/webhooks/delivery/twilio';
  const gatewayToken = 'fixture-webhook-token';
  const { app, path } = await withRequest('twilio', '+12025550123', {
    TWILIO_WEBHOOK_URL: webhookUrl, DELIVERY_WEBHOOK_SECRET: gatewayToken,
  });
  const params = { MessageSid: 'fixture-id', To: '+12025550123', MessageStatus: 'delivered' };
  const signature = computeTwilioSignature(allChannels.TWILIO_AUTH_TOKEN, webhookUrl, params);
  const send = (providedSignature: string, token: string) => app.request(path, {
    method: 'POST', headers: { 'x-twilio-signature': providedSignature, 'x-webhook-token': token },
    body: new URLSearchParams(params),
  });
  assert.equal((await send(signature, 'wrong')).status, 401);
  assert.equal((await send('wrong', gatewayToken)).status, 401);
  const response = await send(signature, gatewayToken);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.upserted, 1);
});

test('production rejects insecure HTTP on HUAWEI_STATUS_CALLBACK and webhook endpoint', () => {
  const base = { ...allChannels, ...production, SMS_PROVIDER: 'huawei' };
  assert.throws(
    () => assertRuntimeSafety(loadEnv({ ...base, HUAWEI_STATUS_CALLBACK: 'http://example.invalid/cb' })),
    /HUAWEI_STATUS_CALLBACK must use HTTPS/,
  );
  assert.throws(
    () => assertRuntimeSafety(loadEnv({
      ...allChannels,
      ...production,
      SMS_PROVIDER: 'webhook',
      WEBHOOK_CONFIG_JSON: JSON.stringify({
        url: 'https://example.invalid/send',
        endpoint: 'http://example.invalid/alt',
        bodyTemplate: { mobile: '{{mobile}}' },
      }),
    })),
    /WEBHOOK_CONFIG_JSON endpoint must use HTTPS/,
  );
});
