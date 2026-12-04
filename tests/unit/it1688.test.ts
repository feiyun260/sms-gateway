import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { It1688SmsProvider } from '../../src/providers/it1688/adapter.ts';
const options = {
  username: 'fixture-user',
  password: 'fixture-pass',
  baseUrl: 'https://example.invalid/sms',
  clock: () => 12345,
};
const input = {
  mobile: '13800138000',
  appId: 'fixture',
  requestId: 'it-test',
  templateCode: 'test',
  providerTemplateId: null,
  signName: null,
  vars: {},
  content: '【fixture】one sign only',
};
const md5 = (s: string) => createHash('md5').update(s).digest('hex');
test('IT1688 signs the exact content, preserves large ids and audits protocol metadata only', async () => {
  const provider = new It1688SmsProvider({
    ...options,
    fetchImpl: async (url, init) => {
      assert.equal(String(url), options.baseUrl + '/api/sendMessageMass');
      assert.equal(init?.method, 'POST');
      assert.deepEqual(JSON.parse(String(init.body)), {
        userName: options.username,
        content: input.content,
        phoneList: [input.mobile],
        timestamp: 12345,
        sign: md5(options.username + '12345' + md5(options.password)),
      });
      return new Response('{"code":0,"msgId":90071992547409933,"message":"private echo"}');
    },
  });
  const result = await provider.submit(input);
  assert.equal(result.accepted, true);
  assert.equal(result.providerRequestId, '90071992547409933');
  assert.deepEqual(JSON.parse(result.responseBody!), {
    providerCode: '0',
    providerRequestId: result.providerRequestId,
  });
  assert.ok(!JSON.stringify(result.submitPayload).includes(input.mobile));
});
test('IT1688 ambiguous outcomes never authorize resending', async () => {
  for (const reply of [
    new DOMException('', 'TimeoutError'),
    new DOMException('', 'AbortError'),
    Object.assign(new Error(), { code: 'ECONNRESET' }),
    new Response('corrupt'),
    new Response('{"code":0}'),
    new Response('{"code":1,"message":"provider echo"}'),
    ...[408, 429, 502, 504].map((status) => new Response('gateway', { status })),
  ]) {
    const p = new It1688SmsProvider({
      ...options,
      fetchImpl: async () => {
        if (reply instanceof Error) throw reply;
        return reply as Response;
      },
    });
    const r = await p.submit(input);
    assert.equal(r.accepted, false);
    assert.equal(r.failure.failureClass, 'provider_unknown');
    assert.equal(r.failure.action, 'WAIT_AND_QUERY');
    assert.equal(r.failure.retryable, false);
  }
  for (const [reply, cls, scope] of [
    [Response.json({ code: 'RATE_LIMITED', message: 'rate limited' }, { status: 429 }), 'provider_transient', undefined],
    [Object.assign(new Error(), { cause: { code: 'ECONNREFUSED' } }), 'provider_transient', undefined],
    [Response.json({ code: 1001, message: '帐号余额不足' }), 'provider_permanent', 'provider'],
    [Response.json({ code: 1, message: '签名未报备' }), 'provider_permanent', 'template'],
  ] as const) {
    const p = new It1688SmsProvider({
      ...options,
      fetchImpl: async () => {
        if (reply instanceof Error) throw reply;
        return reply;
      },
    });
    const r = await p.submit(input);
    assert.equal(r.accepted, false);
    assert.equal(r.failure.failureClass, cls);
    assert.equal(r.failure.scope, scope);
  }
});
test('destructive report queue retains every ordinal and excludes raw echoes', async () => {
  const p = new It1688SmsProvider({
    ...options,
    fetchImpl: async (url, init) => {
      assert.equal(String(url), options.baseUrl + '/api/getReport');
      assert.equal(JSON.parse(String(init?.body)).limit, 500);
      return new Response(
        '{"code":0,"data":[{"msgId":90071992547409933,"phone":"13800138000","status":"DELIVRD","message":"private"},{"phone":"bad"},{"msgId":"x","phone":"bad"},{"msgId":"x","phone":"13800138000","status":"unrecognized"}]}',
      );
    },
  });
  const rows = await p.pullRawDeliveryReports();
  assert.deepEqual(
    rows.map((r) => r.parseStatus),
    ['parsed', 'missing_id', 'invalid_format', 'invalid_format'],
  );
  assert.equal(rows[0].providerRequestId, '90071992547409933');
  assert.ok(!JSON.stringify(rows[0].rawSummary).includes('private'));
});
