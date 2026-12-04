import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../../src/app.ts';
import { loadEnv } from '../../src/config/env.ts';
import { MockSmsProvider } from '../../src/providers/mock/adapter.ts';
import { ProviderRegistry } from '../../src/providers/registry.ts';
import type { ProviderSubmitInput } from '../../src/providers/types.ts';
import { createRepositories } from '../../src/repositories/index.ts';
import { DeliveryReportService } from '../../src/services/delivery-report-service.ts';
import { signMessageRequest } from '../../src/utils/signature.ts';

const base = '/api/admin';
const origin = 'http://localhost';
const now = Date.now();
const credentials = { username: 'fixture-admin', password: 'example-admin-password' };
const partnerKey = 'demo-secret-replace-in-prod';
const sendInput = {
  appId: 'demo-app',
  templateCode: 'LOGIN_CODE',
  mobile: '13800138000',
  vars: { code: '0000' },
};
const localHeaders = { 'x-forwarded-for': '127.0.0.1' };

class EchoingMock extends MockSmsProvider {
  override async submit(input: ProviderSubmitInput) {
    const result = await super.submit(input);
    return {
      ...result,
      submitPayload: { ...result.submitPayload, appSecret: partnerKey },
      responseBody: JSON.stringify({
        providerRequestId: result.providerRequestId,
        mobile: input.mobile,
        appSecret: partnerKey,
        password: credentials.password,
      }),
    };
  }
}

async function fixture(settings: NodeJS.ProcessEnv = {}) {
  const env = loadEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    STORAGE_DRIVER: 'memory',
    SEED_DEMO_DATA: 'true',
    TRUST_PROXY: 'true',
    ADMIN_USERNAME: credentials.username,
    ADMIN_PASSWORD: credentials.password,
    ADMIN_SESSION_SECRET: 'example-fixture-session-key',
    ...settings,
  });
  const { repositories } = await createRepositories(env);
  const registry = new ProviderRegistry().register(new EchoingMock({ clock: () => now }));
  let clock = now;
  const app = createApp({ env, repositories, providerRegistry: registry, clock: () => clock });
  const get = (path: string, cookie?: string) => app.request(`${base}${path}`, {
    headers: cookie ? { cookie } : {},
  });
  const post = (path: string, body: unknown, cookie = '', headers: Record<string, string> = {}) => app.request(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, ...localHeaders, ...headers },
    body: JSON.stringify(body),
  });
  const login = async () => {
    const response = await post('/auth/login', credentials, '', { origin });
    assert.equal(response.status, 200);
    const header = response.headers.get('set-cookie');
    assert.ok(header);
    return { response, header, cookie: header.split(';')[0] };
  };
  let sequence = 0;
  const send = (overrides: Partial<typeof sendInput> & { requestId?: string } = {}) => {
    const input = {
      ...sendInput,
      ...overrides,
      timestamp: now / 1000 | 0,
      requestId: overrides.requestId ?? `integration-${++sequence}`,
      nonce: `integration-nonce-${sequence}`,
    };
    return app.request('/api/v1/messages/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...localHeaders },
      body: JSON.stringify({ ...input, signature: signMessageRequest(input, partnerKey) }),
    });
  };
  return {
    app, get, post, login, send, repositories,
    delivery: new DeliveryReportService(repositories, registry),
    setClock: (value: number) => { clock = value; },
  };
}

function assertRedacted(text: string) {
  for (const forbidden of [sendInput.mobile, partnerKey, credentials.password, 'appSecret']) {
    assert.ok(!text.includes(forbidden), 'Admin response exposed a sensitive value or field');
  }
}

test('serves both admin entry URLs with security headers and native UI controls', async () => {
  const { app } = await fixture();
  for (const path of ['/admin', '/admin/']) {
    const response = await app.request(path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/html; charset=utf-8$/i);
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    const html = await response.text();
    assert.match(html, /SMS Gateway/);
    assert.match(html, /<dialog\b/);
    assert.doesNotMatch(html, /\b(?:confirm|alert)\s*\(|\p{Extended_Pictographic}/u);
  }
});

test('all protected admin routes require a valid session', async () => {
  const { get, post } = await fixture();
  const responses = await Promise.all([
    get('/overview'), get('/messages'), get('/config'), get('/auth/me'), get('/unknown'),
    get('/messages/missing'), post('/providers/mock/pause', { paused: true }),
    post('/test-send', sendInput), post('/auth/logout', {}),
  ]);
  for (const response of responses) {
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, 'ADMIN_UNAUTHORIZED');
  }
});

test('checks credentials, issues a secure HTTPS cookie, and rejects expired sessions', async () => {
  const { app, post, get, login, setClock } = await fixture();
  const bad = await post('/auth/login', { ...credentials, password: 'incorrect' });
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('set-cookie'), null);
  const { response, header, cookie } = await login();
  assert.match(header, /; HttpOnly/);
  assert.match(header, /; SameSite=Lax/);
  assert.match(header, /; Path=\//);
  assert.doesNotMatch(header, /; Secure/);
  const expiry = now + 12 * 3600 * 1000;
  assert.deepEqual(await response.json(), { ok: true, data: { username: credentials.username, expiresAt: expiry } });
  const https = await app.request('https://gateway.example.test/api/admin/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://gateway.example.test' },
    body: JSON.stringify(credentials),
  });
  assert.equal(https.status, 200);
  assert.match(https.headers.get('set-cookie') ?? '', /; Secure/);
  assert.equal((await get('/auth/me', `${cookie}x`)).status, 401);
  setClock(expiry);
  assert.equal((await get('/auth/me', cookie)).status, 401);
});

test('returns the session, range-aware overview, and public config without secrets', async () => {
  const { get, login, send, post, setClock } = await fixture();
  const { cookie } = await login();
  assert.equal((await (await get('/auth/me', cookie)).json()).data.username, credentials.username);
  assert.equal((await send()).status, 200);
  const rejected = await post('/test-send', { ...sendInput, vars: {} }, cookie);
  assert.equal(rejected.status, 400);
  const response = await get('/overview', cookie);
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.rangeHours, 24);
  assert.equal(data.storageDriver, 'memory');
  assert.equal(data.defaultProvider, 'mock');
  assert.deepEqual(data.summary, { total: 2, accepted: 1, submitFailed: 0, rejected: 1, received: 0, successRate: 0.5 });
  assert.equal(data.byApp[0].appId, 'demo-app');
  assert.equal(data.topErrors[0].errorCode, 'INVALID_TEMPLATE_VARIABLES');
  assert.equal(data.failedTemplates[0].templateCode, 'LOGIN_CODE');
  assert.equal(data.providers[0].capabilities.supportsDeliveryWebhook, true);
  assert.equal(data.providers[0].health.global.state, 'closed');
  assert.equal(data.providers[0].health.paused, false);
  const config = await get('/config', cookie);
  assert.equal(config.status, 200);
  const configText = await config.text();
  assertRedacted(configText);
  const configData = JSON.parse(configText).data;
  assert.equal(configData.apps[0].appId, 'demo-app');
  assert.ok(configData.apps[0].allowlistIps.includes('127.0.0.1'));
  assert.equal(configData.templates[0].templateCode, 'LOGIN_CODE');
  setClock(now + 25 * 3600 * 1000);
  const newer = await login();
  assert.equal((await (await get('/overview?hours=24', newer.cookie)).json()).data.summary.total, 0);
  for (const hours of [168, 720]) {
    const range = await get(`/overview?hours=${hours}`, newer.cookie);
    const overview = (await range.json()).data;
    assert.equal(overview.rangeHours, hours);
    assert.equal(overview.summary.total, 2);
  }
  assert.equal((await get('/overview?hours=999', newer.cookie)).status, 400);
});

test('filters and masks message audit records, attempts, provider logs, and delivery', async () => {
  const { get, login, send, delivery } = await fixture();
  const { cookie } = await login();
  const submitted = await send();
  assert.equal(submitted.status, 200);
  const { requestId } = (await submitted.json()).data;
  assert.equal((await delivery.pullFromProvider('mock')).upserted, 1);
  for (const query of [requestId, '8000', 'LOGIN_CODE']) {
    const list = await get(`/messages?limit=1&appId=demo-app&status=accepted&providerName=mock&query=${query}`, cookie);
    assert.equal(list.status, 200);
    const text = await list.text();
    assertRedacted(text);
    const [row] = JSON.parse(text).data;
    assert.equal(row.requestId, requestId);
    assert.equal(row.mobileMasked, '138****8000');
    assert.ok(!Object.hasOwn(row, 'mobile'));
  }
  for (const filter of ['status=rejected', 'appId=missing', 'providerName=missing', 'query=missing']) {
    const list = await get(`/messages?${filter}`, cookie);
    assert.deepEqual((await list.json()).data, []);
  }
  const details = await get(`/messages/${requestId}`, cookie);
  assert.equal(details.status, 200);
  const text = await details.text();
  assertRedacted(text);
  const { data } = JSON.parse(text);
  assert.equal(data.mobileMasked, '138****8000');
  assert.equal(data.contentLength, 'Your verification code is 0000'.length);
  assert.ok(!Object.hasOwn(data, 'contentPreview'));
  assert.ok(!Object.hasOwn(data, 'renderedContent'));
  assert.ok(!text.includes('Your verification code is'));
  assert.equal(data.attempts[0].resultStatus, 'accepted');
  assert.equal(data.providerResponseLogs[0].httpStatus, 200);
  assert.equal(data.providerResponseLogs[0].responseBody.providerRequestId, data.providerRequestId);
  assert.equal(data.delivery.deliveryStatus, 'delivered');
  assert.equal(data.delivery.smsCount, 1);
  assert.equal((await get('/messages/missing', cookie)).status, 404);
});

test('message detail removes synthetic OTP from the entire response and reports preview length', async () => {
  const { get, login, send } = await fixture();
  const { cookie } = await login();
  const submitted = await send({ ...sendInput, requestId: 'otp-redaction', vars: { code: 'OTP-948271-SECRET' } });
  assert.equal(submitted.status, 200);
  const details = await get('/messages/otp-redaction', cookie);
  const responseText = await details.text();
  assert.ok(!responseText.includes('OTP-948271-SECRET'));
  assert.ok(!responseText.includes('Your verification code is'));
  const { data } = JSON.parse(responseText);
  const original = 'Your verification code is OTP-948271-SECRET';
  assert.equal(data.contentLength, original.length);
  assert.ok(!Object.hasOwn(data, 'contentPreview'));
  assert.ok(!Object.hasOwn(data, 'renderedContent'));
});

test('admin config redacts mobile and secret-like remarks', async () => {
  const { get, login } = await fixture();
  const { cookie } = await login();
  const response = await get('/config', cookie);
  const body = await response.text();
  assert.ok(!body.includes('13800138000'));
  assert.ok(!body.includes('fixture-secret-value'));
});

test('manual pause blocks API and admin sends and can be reversed', async () => {
  const { get, login, post, send } = await fixture();
  const { cookie } = await login();
  assert.equal((await post('/providers/missing/pause', { paused: true }, cookie)).status, 404);
  assert.equal((await post('/providers/mock/pause', { paused: 'true' }, cookie)).status, 400);
  const paused = await post('/providers/mock/pause', { paused: true }, cookie);
  assert.equal((await paused.json()).data.paused, true);
  assert.equal((await (await get('/overview', cookie)).json()).data.providers[0].health.paused, true);
  for (const blocked of [await send(), await post('/test-send', sendInput, cookie)]) {
    assert.equal(blocked.status, 503);
    assert.equal((await blocked.json()).code, 'PROVIDER_PAUSED');
  }
  const resumed = await post('/providers/mock/pause', { paused: false }, cookie);
  assert.equal((await resumed.json()).data.paused, false);
  assert.equal((await send()).status, 200);
});

test('test-send uses the signed message pipeline and persists audit without returning secrets', async () => {
  const { get, login, post, repositories } = await fixture();
  const { cookie } = await login();
  const missing = await post('/test-send', { ...sendInput, provider: 'not-registered' }, cookie);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'PROVIDER_NOT_FOUND');
  const denied = await post('/test-send', sendInput, cookie, { 'x-forwarded-for': '192.0.2.8' });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, 'IP_NOT_ALLOWED');
  const result = await post('/test-send', { ...sendInput, provider: 'mock' }, cookie);
  assert.equal(result.status, 200);
  const text = await result.text();
  assertRedacted(text);
  const { data } = JSON.parse(text);
  assert.match(data.requestId, /^admin-/);
  assert.equal(data.status, 'accepted');
  const row = await repositories.requestRepository.findByRequestId(data.requestId);
  assert.equal(row?.renderedContent, 'Your verification code is 0000');
  assert.equal((await repositories.attemptRepository.findByRequestId(data.requestId)).length, 1);
  assert.equal((await get(`/messages/${data.requestId}`, cookie)).status, 200);
});

test('test-send is disabled in production and creates no audit records', async () => {
  const { app, post, repositories } = await fixture({ NODE_ENV: 'production' });
  const loggedIn = await app.request('https://gateway.example.test/api/admin/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(credentials),
  });
  const cookie = loggedIn.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const result = await post('/test-send', sendInput, cookie);
  assert.equal(result.status, 403);
  assert.equal((await result.json()).code, 'ADMIN_TEST_SEND_DISABLED');
  assert.deepEqual(await repositories.requestRepository.listRecent({ limit: 1 }), []);
});

test('rejects cross-origin writes including login, Referer fallback, and browser writes without provenance', async () => {
  const { login, post } = await fixture();
  const { cookie } = await login();
  const evil = 'https://other.example.test';
  for (const response of [
    await post('/auth/login', credentials, '', { origin: evil }),
    await post('/providers/mock/pause', { paused: true }, cookie, { origin: evil, referer: `${origin}/admin` }),
    await post('/auth/logout', {}, cookie, { referer: `${evil}/admin` }),
    await post('/auth/logout', {}, cookie, { 'sec-fetch-site': 'same-site' }),
    await post('/auth/logout', {}, cookie, { origin: 'null' }),
  ]) {
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'ADMIN_CSRF_FORBIDDEN');
  }
  assert.equal((await post('/providers/mock/pause', { paused: false }, cookie, { referer: `${origin}/admin` })).status, 200);
});

test('logout expires the cookie and invalidates its session without affecting other sessions', async () => {
  const { get, login, post } = await fixture();
  const { cookie } = await login();
  const other = await login();
  const logout = await post('/auth/logout', {}, cookie);
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie') ?? '', /Max-Age=0/);
  assert.deepEqual(await logout.json(), { ok: true });
  assert.equal((await get('/auth/me', cookie)).status, 401);
  assert.equal((await get('/auth/me', other.cookie)).status, 200);
});
