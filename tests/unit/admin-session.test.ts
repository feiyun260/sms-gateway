import assert from 'node:assert/strict';
import test from 'node:test';
import { loadEnv } from '../../src/config/env.ts';
import { AdminSessionService } from '../../src/services/admin-session-service.ts';

const env = loadEnv({
  ADMIN_USERNAME: 'example-admin',
  ADMIN_PASSWORD: 'example-password',
  ADMIN_SESSION_SECRET: 'example-session-secret-not-for-use',
  ADMIN_SESSION_TTL_HOURS: '1',
});

test('admin login checks credentials and unsigned default credentials are disabled', () => {
  const service = new AdminSessionService(env);
  assert.equal(service.verifyCredentials('example-admin', 'example-password'), true);
  assert.equal(service.verifyCredentials('example-admin', 'incorrect'), false);
  assert.equal(service.verifyCredentials('other', 'example-password'), false);
  assert.equal(new AdminSessionService(loadEnv({})).verifyCredentials('admin', ''), false);
});

test('signed admin cookies are HttpOnly, reject tampering and expire', () => {
  let now = 0;
  const service = new AdminSessionService(env, () => now);
  assert.equal(service.login('example-admin', 'incorrect', true), undefined);
  const cookie = service.login('example-admin', 'example-password', true);
  assert.ok(cookie);
  assert.match(cookie, /; HttpOnly; SameSite=Strict; Secure$/);
  const pair = cookie.split(';')[0];
  assert.equal(service.parseCookie(`unrelated=1; ${pair}`)?.username, 'example-admin');
  assert.equal(service.parseCookie(`${pair}0`), undefined);
  assert.match(service.clearCookie(true), /Max-Age=0; HttpOnly; SameSite=Strict; Secure$/);
  now = 60 * 60 * 1000;
  assert.equal(service.parseCookie(pair), undefined);
});
