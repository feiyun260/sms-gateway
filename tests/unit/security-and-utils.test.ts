import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveClientIp } from '../../src/utils/ip.ts';
import { maskMobile, maskSensitive } from '../../src/utils/masking.ts';
import { hashMessageRequest } from '../../src/utils/request-hash.ts';
import { canonicalMessageRequest, signMessageRequest, verifyMessageRequestSignature } from '../../src/utils/signature.ts';
import { renderTemplate } from '../../src/utils/template.ts';
import { assertIdentifier, assertMobile, assertNonce } from '../../src/utils/validation.ts';

const request = {
  appId: 'app', timestamp: 123, nonce: 'nonce-001', requestId: 'request-1',
  templateCode: 'demo', mobile: '13800138000', vars: { z: 'Z', a: 'A' },
};

test('canonical HMAC input orders keys and binds variables and provider overrides', () => {
  assert.equal(canonicalMessageRequest(request),
    '{"appId":"app","mobile":"13800138000","nonce":"nonce-001","requestId":"request-1","templateCode":"demo","timestamp":123,"vars":{"a":"A","z":"Z"}}');
  const key = 'example-key';
  const signed = { ...request, signature: signMessageRequest(request, key) };
  assert.equal(verifyMessageRequestSignature(signed, key), true);
  assert.equal(verifyMessageRequestSignature({ ...signed, provider: 'mock' }, key), false);
  assert.equal(verifyMessageRequestSignature({ ...signed, vars: { a: 'X' } }, key), false);
  assert.equal(verifyMessageRequestSignature({ ...signed, signature: 'bad' }, key), false);
});

test('semantic hash ignores authentication metadata and sorts nested keys', () => {
  const first = { ...request, vars: { value: { b: 2, a: 1 } } };
  const retry = { ...first, timestamp: 456, nonce: 'nonce-002', vars: { value: { a: 1, b: 2 } } };
  assert.equal(hashMessageRequest(first), hashMessageRequest(retry));
  assert.notEqual(hashMessageRequest(first), hashMessageRequest({ ...retry, provider: 'mock' }));
});

test('validation accepts both mobile formats and rejects invalid identifiers and nonce', () => {
  assert.equal(assertMobile(request.mobile), request.mobile);
  assert.equal(assertMobile('+447700900123'), '+447700900123');
  assert.throws(() => assertMobile('+047700900123'));
  assert.throws(() => assertIdentifier('not allowed'));
  assert.throws(() => assertNonce('short'));
  assert.equal(maskMobile(request.mobile), '138****8000');
  assert.equal(maskMobile('+447700900123'), '+4477****123');
  assert.equal(maskMobile('+1234567'), '+123****567');
  assert.deepEqual(maskSensitive({ Authorization: 'fixture', child: [{ app_secret: 'fixture' }] }), {
    Authorization: '[REDACTED]', child: [{ app_secret: '[REDACTED]' }],
  });
});

test('template rendering validates typed variables and honors each signature mode', () => {
  const template = {
    contentPattern: '{name} / {{count}}',
    varsSchema: { name: { type: 'string', maxLength: 4 }, count: { type: 'integer' } },
    signName: '',
  };
  const vars = { name: 'demo', count: 2 };
  assert.deepEqual(renderTemplate({ ...template, signatureMode: 'prepend' }, vars, 'Example'), {
    content: '【Example】demo / 2', signName: null,
  });
  assert.deepEqual(renderTemplate({ ...template, signatureMode: 'keep' }, vars, 'Example'), {
    content: 'demo / 2', signName: null,
  });
  assert.deepEqual(renderTemplate({ ...template, signatureMode: 'provider' }, vars, 'Example'), {
    content: 'demo / 2', signName: 'Example',
  });
  for (const invalid of [{ name: 'demo' }, { name: 'demo', count: '2' }, { name: 'longer', count: 2 }]) {
    assert.throws(() => renderTemplate({ ...template, signatureMode: 'keep' }, invalid, 'Example'));
  }
});

test('proxy headers are opt-in and mapped addresses normalize', () => {
  const ip = { remoteAddress: '::ffff:127.0.0.1', forwardedFor: 'invalid, 192.0.2.8, ::1' };
  assert.equal(resolveClientIp({ ...ip, trustProxy: false }), '127.0.0.1');
  assert.equal(resolveClientIp({ ...ip, trustProxy: true }), '192.0.2.8');
  assert.equal(resolveClientIp({ trustProxy: false, forwardedFor: '::1' }), null);
});
