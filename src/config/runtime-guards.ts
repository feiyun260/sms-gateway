import { isPlaceholder, requirePostgresUrl } from './env.ts';
import type { AppEnv } from './env.ts';
import { assertProviderEndpointSafety, assertRequiredProviderEnv } from './provider-env.ts';

function isUnsafe(value: string, minimumLength: number): boolean {
  return value.trim().length < minimumLength || isPlaceholder(value);
}

export function assertRuntimeSafety(env: AppEnv, usesSignFallback = false): void {
  if (env.NODE_ENV !== 'production') return;

  if (env.SMS_PROVIDER === 'mock') {
    throw new Error('Production SMS_PROVIDER cannot be mock');
  }
  if (env.STORAGE_DRIVER === 'memory') {
    throw new Error('Production STORAGE_DRIVER cannot be memory');
  }
  if (isUnsafe(env.ADMIN_PASSWORD, 8)) {
    throw new Error('Production ADMIN_PASSWORD is unsafe');
  }
  if (isUnsafe(env.ADMIN_SESSION_SECRET, 24)) {
    throw new Error('Production ADMIN_SESSION_SECRET is unsafe');
  }
  if (env.STORAGE_DRIVER === 'postgres') {
    requirePostgresUrl(env.DATABASE_URL);
  }
  if (env.TRUST_PROXY && isUnsafe(env.PROXY_SHARED_SECRET ?? '', 32)) {
    throw new Error('Production PROXY_SHARED_SECRET is unsafe');
  }
  if ((usesSignFallback || env.SMS_PROVIDER === 'it1688' || (env.IT1688_USERNAME && env.IT1688_PASSWORD))
    && (isUnsafe(env.SMS_DEFAULT_SIGN_NAME, 1) || env.SMS_DEFAULT_SIGN_NAME.trim().toLowerCase() === 'yourapp')) {
    throw new Error('Production SMS_DEFAULT_SIGN_NAME is unsafe');
  }
  assertProviderEndpointSafety(env);
  assertRequiredProviderEnv(env);
}
