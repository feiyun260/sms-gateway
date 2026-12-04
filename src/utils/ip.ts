import { isIP } from 'node:net';

export function normalizeIp(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) {
    return null;
  }
  if (isIP(value) === 4) {
    return value;
  }
  if (isIP(value) !== 6 || value.includes('%')) {
    return null;
  }
  const canonical = new URL(`http://[${value}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (mapped) {
    const high = parseInt(mapped[1], 16);
    const low = parseInt(mapped[2], 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return canonical;
}

export function resolveClientIp(input: {
  trustProxy: boolean;
  remoteAddress?: string;
  forwardedFor?: string;
}): string | null {
  if (input.trustProxy) {
    for (const candidate of input.forwardedFor?.split(',') ?? []) {
      const ip = normalizeIp(candidate);
      if (ip) {
        return ip;
      }
    }
  }
  return normalizeIp(input.remoteAddress);
}
