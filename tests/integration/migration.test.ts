import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createApp } from '../../src/app.ts';
import { loadEnv } from '../../src/config/env.ts';
import { assertRuntimeSafety } from '../../src/config/runtime-guards.ts';
import { createMemoryRepositories } from '../../src/repositories/memory/index.ts';
import { signMessageQuery, signMessageRequest } from '../../src/utils/signature.ts';
import { renderTemplate } from '../../src/utils/template.ts';
import { ProviderRegistry } from '../../src/providers/registry.ts';
import { MockSmsProvider } from '../../src/providers/mock/adapter.ts';

const mobile = '13800138000',
  secret = 'demo-secret-replace-in-prod';
function setup(settings: NodeJS.ProcessEnv = {}, provider = new MockSmsProvider()) {
  const env = loadEnv({
    NODE_ENV: 'test',
    TRUST_PROXY: 'true',
    LEGACY_V1_COMPAT_APP_IDS: 'demo-app',
    ...settings,
  });
  const repositories = createMemoryRepositories({ seed: true });
  const app = createApp({
    env,
    repositories,
    providerRegistry: new ProviderRegistry().register(provider),
  });
  const input = {
    appId: 'demo-app',
    mobile,
    requestId: 'migration-test',
    templateCode: 'LOGIN_CODE',
    timestamp: Math.floor(Date.now() / 1000),
    nonce: randomUUID(),
    vars: { code: '0000' },
  };
  const legacy = (p: Omit<typeof input, 'vars'> & { vars: object } = input) =>
    createHmac('sha256', secret)
      .update(
        `appId=${p.appId}&mobile=${p.mobile}&nonce=${p.nonce}&templateCode=${p.templateCode}&timestamp=${p.timestamp}&vars=${JSON.stringify(p.vars)}`,
      )
      .digest('hex');
  const send = (p: object, headers = {}) =>
    app.request('/api/v1/messages/send', {
      method: 'POST',
      headers: {
        'x-forwarded-for': '127.0.0.1',
        'x-request-id': 'test-trace',
        ...headers,
      },
      body: JSON.stringify(p),
    });
  return { env, app, repositories, input, legacy, send };
}

test('compatibility authenticates once before claiming a nonce and never permits unsigned routing', async () => {
  const { input, legacy, send, repositories, app } = setup();
  const calls: string[] = [];
  const find = repositories.partnerRepository.findByAppId,
    claim = repositories.nonceRepository.claim;
  repositories.partnerRepository.findByAppId = (...args) => {
    calls.push('lookup');
    return find(...args);
  };
  repositories.nonceRepository.claim = (...args) => {
    calls.push('claim');
    return claim(...args);
  };
  const body = { ...input, signature: legacy() };
  for (const provider of ['mock', '']) assert.notEqual((await send({ ...body, provider })).status, 200);
  assert.ok(!calls.includes('claim'));
  calls.length = 0;
  const ok = await send(body);
  assert.equal(ok.status, 200);
  assert.deepEqual(calls, ['lookup', 'claim']);
  const reply = await ok.json();
  assert.equal(reply.success, true);
  assert.equal(reply.data.provider, 'mock');
  assert.equal(reply.data.errorMessage, '');
  assert.equal((await app.request('/api/v1/messages/migration-test')).status, 400);
  const query = { ...input, nonce: randomUUID() };
  const signedHeaders = {
    'x-app-id': query.appId,
    'x-timestamp': String(query.timestamp),
    'x-nonce': query.nonce,
    'x-signature': signMessageQuery(query, secret),
    'x-forwarded-for': '127.0.0.1',
  };
  assert.equal(
    (
      await (
        await app.request('/api/v1/messages/migration-test', {
          headers: signedHeaders,
        })
      ).json()
    ).success,
    true,
  );
  const off = setup({ LEGACY_V1_COMPAT_APP_IDS: '' });
  assert.equal((await off.send({ ...off.input, signature: off.legacy() })).status, 401);
});

test('pre-authentication errors depend on protocol header, not on existence of the partner', async () => {
  const { input, send, repositories } = setup();
  const lookup = repositories.partnerRepository.findByAppId;
  let reads = 0;
  repositories.partnerRepository.findByAppId = (...args) => {
    reads++;
    return lookup(...args);
  };
  for (const standard of [false, true])
    for (const expired of [true, false]) {
      const before = reads;
      const responses = [];
      for (const appId of ['demo-app', 'not-registered']) {
        const response = await send(
          {
            ...input,
            appId,
            timestamp: expired ? 1 : input.timestamp,
            signature: '0'.repeat(64),
          },
          standard ? { 'x-gateway-protocol': 'v2' } : {},
        );
        const body = await response.json();
        responses.push(body);
        assert.equal(response.status, expired && !standard ? 400 : 401);
        assert.equal(
          body.code,
          expired
            ? standard
              ? 'TIMESTAMP_OUT_OF_WINDOW'
              : 'TIMESTAMP_EXPIRED'
            : standard
              ? 'UNAUTHORIZED'
              : 'SIGNATURE_INVALID',
        );
        assert.equal(body.success, standard ? undefined : false);
      }
      assert.deepEqual(responses[0], responses[1]);
      assert.equal(reads - before, expired ? 0 : 2);
    }
});

test('legacy template failure uses mapped code and null hash forbids replay', async () => {
  const { input, legacy, send, repositories } = setup();
  const invalid = { ...input, vars: {} };
  const originalFind = repositories.partnerRepository.findByAppId;
  const originalClaim = repositories.nonceRepository.claim;
  let claims = 0;
  repositories.partnerRepository.findByAppId = async (...args) => originalFind(...args);
  repositories.nonceRepository.claim = async (...args) => {
    claims++;
    return originalClaim(...args);
  };
  const error = await send({ ...invalid, signature: legacy(invalid) });
  assert.equal((await error.json()).code, 'TEMPLATE_VARS_INVALID');
  assert.equal(claims, 1);
  await repositories.requestRepository.update(input.requestId, {
    requestHash: null,
  });
  const retry = { ...input, nonce: randomUUID() };
  const r = await send({ ...retry, signature: legacy(retry) });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).code, 'REQUEST_DUPLICATED');
});

test('scalar preserves primitive types and exception audit contains only masked summary', async () => {
  const template = {
    signName: '',
    signatureMode: 'keep' as const,
    contentPattern: '{x}',
    varsSchema: { x: { type: 'scalar', maxLength: 5 } },
  };
  for (const x of [false, 123, 'hello']) assert.equal(renderTemplate(template, { x }, '').content, String(x));
  for (const x of [{}, [], null, '123456'])
    assert.throws(() => renderTemplate(template, { x }, ''), /template variable/);
  const mock = new MockSmsProvider();
  mock.submit = async () => {
    throw new Error('simulated');
  };
  const { input, send, repositories } = setup({}, mock);
  const original = await repositories.templateRepository.findByCode(input.templateCode);
  await repositories.templateRepository.create({
    ...original!,
    templateCode: 'scalar-test',
    ...template,
  });
  const data = {
    ...input,
    templateCode: 'scalar-test',
    vars: { x: false, n: 42 },
  };
  await send({ ...data, signature: signMessageRequest(data, secret) });
  const row = await repositories.requestRepository.findByRequestId(data.requestId);
  assert.deepEqual(row?.varsJson, data.vars);
  const [attempt] = await repositories.attemptRepository.findByRequestId(data.requestId);
  assert.deepEqual(Object.keys(attempt.submitPayload).sort(), ['contentLength', 'mobile', 'requestId']);
  assert.notEqual(attempt.submitPayload.mobile, mobile);
});

test('six compatibility consumers read legacy fields and queries remain owner-scoped on a shared IP', async () => {
  const ids = Array.from({ length: 6 }, (_, i) => `fixture-client-${i}`);
  const { repositories, input, legacy, send, app } = setup({
    LEGACY_V1_COMPAT_APP_IDS: ids.join(','),
  });
  for (const [i, appId] of ids.entries()) {
    await repositories.partnerRepository.create({
      appId,
      appName: 'Fixture',
      appSecret: secret,
      allowlistIps: ['127.0.0.1'],
      defaultProvider: 'mock',
      status: 1,
      remark: null,
    });
    const p = {
      ...input,
      appId,
      requestId: `fixture-order-${i}`,
      nonce: randomUUID(),
    };
    const r = await send({ ...p, signature: legacy(p) });
    const body = await r.json();
    assert.equal(body.success, true);
    assert.equal(body.code, 'ACCEPTED');
    assert.equal(typeof body.message, 'string');
    assert.equal(body.data.provider, 'mock');
    assert.equal(body.data.errorMessage, '');
    const query = async (requestId: string, v2 = false) => {
      const q = { ...p, requestId, nonce: randomUUID() };
      return app.request('/api/v1/messages/' + requestId, {
        headers: {
          'x-app-id': appId,
          'x-timestamp': String(q.timestamp),
          'x-nonce': q.nonce,
          'x-signature': signMessageQuery(q, secret),
          'x-forwarded-for': '127.0.0.1',
          'x-request-id': 'fixture-query',
          ...(v2 && { 'x-gateway-protocol': 'v2' }),
        },
      });
    };
    const standardQuery=await query(p.requestId,true);
    assert.equal((await standardQuery.json()).success,undefined);
    const row=await repositories.requestRepository.findByRequestId(p.requestId);
    assert.ok(row);
    await repositories.requestRepository.update(p.requestId,{providerName:null});
    const legacyNull=await query(p.requestId);
    const legacyNullBody=await legacyNull.json();
    assert.equal(legacyNullBody.message,'查询成功');
    assert.equal(legacyNullBody.data.providerName,null);
    assert.equal(legacyNullBody.data.provider,null);
    assert.equal(legacyNullBody.data.errorMessage,'');
    await repositories.requestRepository.update(p.requestId,{providerName:row.providerName});
    if (i) {
      const other = await query('fixture-order-0'),
        missing = await query('fixture-no-such-order');
      assert.equal(other.status, 404);
      assert.deepEqual(await other.json(), await missing.json());
    }
  }
});

test('proxy gate checks raw socket and single header before all protected routes', async () => {
  const shared = randomUUID();
  const { app } = setup({ PROXY_SHARED_SECRET: shared });
  const request = (path: string, ip: string, value: string | string[]) =>
    app.request(
      path,
      {},
      {
        incoming: {
          socket: { remoteAddress: ip },
          headers: { 'x-internal-proxy-secret': value },
          rawHeaders: ['X-Internal-Proxy-Secret', ...(Array.isArray(value) ? value : [value])],
        },
      },
    );
  for (const path of ['/openapi.json', '/api/admin/readiness', '/admin']) {
    for (const [ip, value] of [
      ['192.0.2.1', shared],
      ['::1', [shared, shared]],
      ['::1', `${shared}, ${shared}`],
      ['::1', 'wrong'],
    ] as const) {
      assert.equal((await request(path, ip, typeof value === 'string' ? value : [...value])).status, 403);
    }
  }
  assert.equal(
    (
      await app.request(
        '/openapi.json',
        {},
        {
          incoming: {
            socket: { remoteAddress: '::1' },
            headers: { 'x-internal-proxy-secret': shared },
            rawHeaders: ['X-Internal-Proxy-Secret', shared, 'x-internal-proxy-secret', shared],
          },
        },
      )
    ).status,
    403,
  );
  for (const ip of ['127.0.0.1', '::ffff:127.0.0.1', '::1'])
    assert.equal((await request('/openapi.json', ip, shared)).status, 200);
  assert.equal((await app.request('/healthz',{}, {incoming:{socket:{remoteAddress:'127.0.0.1'}}})).status, 200);
  const remoteHealth=await app.request('/healthz',{}, {incoming:{socket:{remoteAddress:'192.0.2.10'}}});
  assert.equal(remoteHealth.status,403);
  assert.equal((await remoteHealth.json()).code,'PROXY_AUTH_REQUIRED');
});

test('production requires safe sign, credentials, HTTPS and protected proxy', () => {
  const env = loadEnv({
    NODE_ENV: 'production',
    SMS_PROVIDER: 'it1688',
    ADMIN_PASSWORD: randomUUID(),
    ADMIN_SESSION_SECRET: randomUUID(),
    IT1688_USERNAME: 'fixture-user',
    IT1688_PASSWORD: randomUUID(),
    SMS_DEFAULT_SIGN_NAME: 'Fixture',
  });
  assert.doesNotThrow(() => assertRuntimeSafety(env));
  for (const change of [
    { SMS_DEFAULT_SIGN_NAME: 'YourApp' },
    { IT1688_PASSWORD: 'replace_me' },
    { IT1688_BASE_URL: 'http://example.invalid' },
    { TRUST_PROXY: true },
  ])
    assert.throws(() => assertRuntimeSafety({ ...env, ...change }));
  assert.throws(
    () =>
      assertRuntimeSafety(
        {
          ...env,
          SMS_PROVIDER: 'webhook',
          IT1688_USERNAME: undefined,
          SMS_DEFAULT_SIGN_NAME: 'YourApp',
        },
        true,
      ),
    /SMS_DEFAULT_SIGN_NAME/,
  );
  assert.throws(() => loadEnv({ DELIVERY_PULL_INTERVAL_MS: '29999' }));
});
