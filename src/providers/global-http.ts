import type { ProviderFailure } from "./types.ts";

export interface HttpOptions {
  endpoint?: string;
  fetchImpl?: typeof fetch;
  clock?: () => number;
  timeoutMs?: number;
}

export function failure(
  code: string,
  transient: boolean,
  httpStatus: number | null,
  message: string,
  retryAfterSeconds?: number,
): ProviderFailure {
  return {
    code,
    failureClass: transient ? "provider_transient" : "provider_permanent",
    retryable: transient,
    action: transient ? "RETRY_LATER" : "CHECK_PROVIDER",
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  };
}

export function getPath(value: unknown, path?: string): unknown {
  if (!path) return undefined;
  return path.split(".").reduce<unknown>(
    (current, key) =>
      current && typeof current === "object"
        ? (current as Record<string, unknown>)[key]
        : undefined,
    value,
  );
}

export function redact(value: unknown, keys: string[]): unknown {
  const hidden = new Set(
    [
      ...keys,
      "password",
      "secret",
      "token",
      "apikey",
      "api_key",
      "apiSecret",
      "authorization",
    ].map((key) => key.toLowerCase()),
  );
  if (Array.isArray(value)) return value.map((item) => redact(item, keys));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map((
      [key, item],
    ) => [
      key,
      hidden.has(key.toLowerCase()) ? "[REDACTED]" : redact(item, keys),
    ]),
  );
}

export async function request(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function readResponseBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
