import { z } from 'zod';

export const identifierSchema = z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/);
export const domesticMobilePattern = /^1[3-9]\d{9}$/;
export const mobileSchema = z.string().regex(/^(?:1[3-9]\d{9}|\+[1-9]\d{6,14})$/);
export const nonceSchema = z.string().regex(/^[a-zA-Z0-9._~-]{8,128}$/);

export function assertIdentifier(value: unknown): string {
  return identifierSchema.parse(value);
}

export function assertMobile(value: unknown): string {
  return mobileSchema.parse(value);
}

export function assertNonce(value: unknown): string {
  return nonceSchema.parse(value);
}
