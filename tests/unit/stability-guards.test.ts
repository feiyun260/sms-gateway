import assert from 'node:assert/strict';
import test from 'node:test';
import { FixedWindowRateLimiter } from '../../src/services/rate-limiter.ts';
import { ProviderSemaphore } from '../../src/services/provider-semaphore.ts';
import { ProviderHealthGate } from '../../src/services/provider-health-gate.ts';
import { AppError } from '../../src/utils/app-error.ts';

const permanent = { failureClass: 'provider_permanent' } as const;
const transient = { failureClass: 'provider_transient' } as const;
const clientError = { failureClass: 'relay_client' } as const;
const blocked = { code: 'PROVIDER_CIRCUIT_OPEN' };

function fixture(threshold = 2) {
  let now = 0;
  const gate = new ProviderHealthGate(threshold, 1000, () => now);
  return { gate, advance: (ms: number) => { now += ms; } };
}

test('fixed window rejects at its limit and recovers exactly at expiry', () => {
  let now = 0;
  const rate = new FixedWindowRateLimiter(2, 1500, () => now);
  rate.consume('a');
  rate.consume('a');
  rate.consume('b');
  assert.throws(() => rate.consume('a'), { code: 'RATE_LIMITED', retryAfterSeconds: 2 });
  now = 1500;
  rate.consume('a');
});

test('semaphore fails fast, isolates channels, and release is idempotent', () => {
  const semaphore = new ProviderSemaphore(1);
  const release = semaphore.acquire('mock');
  semaphore.acquire('webhook')();
  assert.throws(() => semaphore.acquire('mock'), { code: 'PROVIDER_CONCURRENCY_EXCEEDED', retryable: true });
  release();
  const secondRelease = semaphore.acquire('mock');
  release();
  assert.throws(() => semaphore.acquire('mock'), { code: 'PROVIDER_CONCURRENCY_EXCEEDED' });
  secondRelease();
});

test('a permanent failure opens only the affected channel', () => {
  const { gate } = fixture();
  gate.acquire('mock', 'demo')(permanent);
  assert.throws(() => gate.acquire('mock', 'other'), blocked);
  gate.acquire('webhook', 'demo')('success');
});

test('a permanent template failure blocks only that template', () => {
  const { gate } = fixture();
  gate.acquire('mock', 'demo')({ ...permanent, scope: 'template' });
  assert.throws(() => gate.acquire('mock', 'demo'), blocked);
  gate.acquire('mock', 'other')('success');
});

test('transient errors count within a window; local failures never count', () => {
  const { gate, advance } = fixture();
  gate.acquire('mock', 'demo')(transient);
  advance(1000);
  gate.acquire('mock', 'demo')(transient);
  gate.acquire('mock', 'demo')(clientError);
  gate.acquire('mock', 'demo')(transient);
  assert.throws(() => gate.acquire('mock', 'demo'), blocked);
});

test('half-open permits one probe and releases it on local failure; provider failure doubles cooldown', () => {
  const { gate, advance } = fixture();
  gate.acquire('mock', 'demo')(permanent);
  advance(1000);
  const probe = gate.acquire('mock', 'demo');
  assert.throws(() => gate.acquire('mock', 'other'), blocked);
  probe(clientError);
  gate.acquire('mock', 'demo')(transient);
  advance(1999);
  assert.throws(() => gate.acquire('mock', 'demo'), blocked);
  advance(1);
  gate.acquire('mock', 'demo')('success');
  gate.acquire('mock', 'demo')('success');
});

test('a stale successful template lease cannot delete a replacement open circuit', () => {
  const { gate, advance } = fixture(2);
  gate.acquire('mock', 'demo')({ ...transient, scope: 'template' });
  const oldLease = gate.acquire('mock', 'demo');
  gate.acquire('mock', 'demo')({ ...transient, scope: 'template' });
  advance(1000);
  gate.acquire('mock', 'demo')('success');
  gate.acquire('mock', 'demo')({ ...transient, scope: 'template' });
  gate.acquire('mock', 'demo')({ ...transient, scope: 'template' });
  oldLease('success');
  assert.equal(gate.snapshot().mock.templates.demo.state, 'open');
});

test('manual pause is independent of the breaker and can be reversed', () => {
  const { gate } = fixture();
  gate.setPaused('mock', true);
  assert.equal(gate.snapshot().mock.paused, true);
  assert.throws(() => gate.acquire('mock', 'demo'), (error) => error instanceof AppError
    && error.code === 'PROVIDER_PAUSED' && error.action === 'PAUSE_AND_POLL');
  gate.setPaused('mock', false);
  gate.acquire('mock', 'demo')('success');
});
