import { domesticMobilePattern, mobileSchema } from './validation.ts';

/** Return comparable E.164 digits, or null rather than equating two malformed numbers. */
export function normalizePhone(phone: string | null): string | null {
  const compact = phone?.replace(/[\s-]/g, '') ?? '';
  if (domesticMobilePattern.test(compact)) return `86${compact}`;
  if (/^861[3-9]\d{9}$/.test(compact)) return compact;
  const international = compact.startsWith('+') ? compact : `+${compact}`;
  return mobileSchema.safeParse(international).success ? international.slice(1) : null;
}
