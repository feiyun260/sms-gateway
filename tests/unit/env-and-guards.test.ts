import assert from 'node:assert/strict';
import test from 'node:test';
import { loadEnv } from '../../src/config/env.ts';
import { assertRuntimeSafety } from '../../src/config/runtime-guards.ts';

const production = loadEnv({
  NODE_ENV: 'production',
  SMS_PROVIDER: 'webhook',
  WEBHOOK_CONFIG_JSON: JSON.stringify({ url: 'https://example.invalid/sms', bodyTemplate: {} }),
  ADMIN_PASSWORD: 'fixture-password-only',
  ADMIN_SESSION_SECRET: 'fixture-session-value-not-for-deployment',
});

test('environment defaults to local SQLite and mock', () => {
  const env = loadEnv({});
  assert.equal(env.NODE_ENV, 'development');
  assert.equal(env.PORT, 3000);
  assert.equal(env.STORAGE_DRIVER, 'sqlite');
  assert.equal(env.SQLITE_PATH, './data/sms-gateway.db');
  assert.equal(env.SMS_PROVIDER, 'mock');
  assert.equal(env.TRUST_PROXY, false);
  assert.equal(env.SEED_DEMO_DATA, true);
  assert.equal(loadEnv({ NODE_ENV: 'production' }).SEED_DEMO_DATA, false);
});

for (const [raw, expected] of [
  ['true', true],
  ['1', true],
  ['false', false],
  ['0', false],
] as const) {
  test(`parses explicit environment booleans: ${raw}`, () => {
    for (const NODE_ENV of ['development', 'production']) {
      const env = loadEnv({ NODE_ENV, TRUST_PROXY: raw, SEED_DEMO_DATA: raw });
      assert.equal(env.TRUST_PROXY, expected);
      assert.equal(env.SEED_DEMO_DATA, expected);
    }
  });
}

test('rejects invalid booleans and out-of-range ports', () => {
  for (const PORT of ['0', '-1', '65536', '12.5', 'not-a-port']) {
    assert.throws(() => loadEnv({ PORT }), /PORT/);
  }
  assert.throws(() => loadEnv({ TRUST_PROXY: 'maybe' }), /TRUST_PROXY/);
  assert.throws(() => loadEnv({ SEED_DEMO_DATA: '' }), /SEED_DEMO_DATA/);
  assert.equal(loadEnv({ PORT: '65535' }).PORT, 65535);
});

test('runtime guards only apply in production', () => {
  assert.doesNotThrow(() => assertRuntimeSafety(loadEnv({ NODE_ENV: 'test', STORAGE_DRIVER: 'memory' })));
});

test('rejects mock SMS in production', () => {
  assert.throws(() => assertRuntimeSafety({ ...production, SMS_PROVIDER: 'mock' }), /SMS_PROVIDER/);
});

test('rejects memory in production', () => {
  assert.throws(() => assertRuntimeSafety({ ...production, STORAGE_DRIVER: 'memory' }), /STORAGE_DRIVER/);
});

const placeholders = ['', 'change_me', 'change_me_in_production', 'replace_me', 'admin', '123456', 'password'];

test('rejects empty, short and placeholder production passwords', () => {
  for (const ADMIN_PASSWORD of [...placeholders, '1234567', ' PASSWORD ']) {
    assert.throws(() => assertRuntimeSafety({ ...production, ADMIN_PASSWORD }), /ADMIN_PASSWORD/);
  }
});

test('rejects empty, short and placeholder production session secrets', () => {
  for (const ADMIN_SESSION_SECRET of [...placeholders, 'x'.repeat(23), 'x'.repeat(23) + ' ']) {
    assert.throws(() => assertRuntimeSafety({ ...production, ADMIN_SESSION_SECRET }), /ADMIN_SESSION_SECRET/);
  }
});

test('requires a PostgreSQL URL when using PostgreSQL in production', () => {
  for (const DATABASE_URL of [undefined, '', 'sqlite://fixture', 'postgresql://', 'postgres:// ']) {
    assert.throws(() => assertRuntimeSafety({ ...production, STORAGE_DRIVER: 'postgres', DATABASE_URL }), /DATABASE_URL/);
  }
});

test('accepts safe production SQLite and PostgreSQL configuration', () => {
  assert.doesNotThrow(() => assertRuntimeSafety(production));
  for (const protocol of ['postgres://', 'postgresql://']) {
    const DATABASE_URL = `${protocol}localhost/gateway_fixture`;
    assert.doesNotThrow(() => assertRuntimeSafety({ ...production, STORAGE_DRIVER: 'postgres', DATABASE_URL }));
  }
});
