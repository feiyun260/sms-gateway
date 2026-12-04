import { domesticMobilePattern, mobileSchema } from './validation.ts';

export function maskMobile(mobile: string): string {
  if (domesticMobilePattern.test(mobile)) {
    return `${mobile.slice(0, 3)}****${mobile.slice(-4)}`;
  }
  if (mobileSchema.safeParse(mobile).success) {
    return `${mobile.slice(0, Math.min(5, mobile.length - 4))}****${mobile.slice(-3)}`;
  }
  return '[REDACTED]';
}

const sensitive = /(?:secret|authorization|password|token|^signature$|^cookie$)/i;

export function maskSensitive(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return value.replace(/\+\d{7,15}|(?<!\d)1[3-9]\d{9}(?!\d)/g, maskMobile);
  }
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' ? String(value) : value;
  }
  if (value instanceof Date) {
    return value.toJSON();
  }
  if (seen.has(value)) {
    return '[CIRCULAR]';
  }
  seen.add(value);
  const result = Array.isArray(value)
    ? value.map((entry) => maskSensitive(entry, seen))
    : Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      key,
      sensitive.test(key) ? '[REDACTED]' : maskSensitive(entry, seen),
    ]));
  seen.delete(value);
  return result;
}
