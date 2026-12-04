import { createHash, createHmac, type BinaryLike } from 'node:crypto';
import { maskMobile, maskSensitive } from '../utils/masking.ts';
import { domesticMobilePattern, mobileSchema } from '../utils/validation.ts';
import type { ProviderDeliveryReport, ProviderFailure, ProviderSubmitResult } from './types.ts';

export interface CnHttpOptions {
  fetchImpl?: typeof fetch;
  clock?: () => number;
  timeoutMs?: number;
  endpoint?: string;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function hmacSha256(key: BinaryLike, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest();
}

export function e164Mobile(mobile: string): string {
  return domesticMobilePattern.test(mobile) ? `+86${mobile}` : mobile;
}

export function templateValues(
  vars: Record<string, string | number | boolean>,
  order?: readonly string[],
): string[] {
  return order ? order.map((key) => {
    if (!Object.hasOwn(vars, key)) {
      throw new Error(`Missing provider template variable: ${key}`);
    }
    return String(vars[key]);
  }) : Object.values(vars).map(String);
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function firstObject(value: unknown): Record<string, unknown> | undefined {
  return Array.isArray(value) ? object(value[0]) : undefined;
}

export function text(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null;
}

export function parseJson(raw: string): unknown {
  try {
    // Node 26 exposes each primitive's source, preserving numeric IDs larger than MAX_SAFE_INTEGER.
    return JSON.parse(raw, (_key, value: unknown, context?: { source?: string }) => {
      if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)
        && context?.source && /^-?\d+$/u.test(context.source)) {
        return context.source;
      }
      return value;
    }) as unknown;
  } catch {
    return undefined;
  }
}

export function permanent(scope: 'provider' | 'template'): ProviderFailure {
  return {
    code: scope === 'template' ? 'PROVIDER_TEMPLATE_BLOCKED' : 'PROVIDER_REJECTED',
    failureClass: 'provider_permanent',
    action: 'CHECK_PROVIDER',
    retryable: false,
    scope,
  };
}

export function transient(code = 'PROVIDER_UNAVAILABLE'): ProviderFailure {
  return { code, failureClass: 'provider_transient', action: 'RETRY_LATER', retryable: true };
}

const unknownOutcome: ProviderFailure = {
  code: 'PROVIDER_UNKNOWN',
  failureClass: 'provider_unknown',
  action: 'WAIT_AND_QUERY',
  retryable: false,
};

interface Reply {
  id?: unknown;
  code: string | null;
  failure?: ProviderFailure;
}

export async function submitCnRequest({
  url, init, options, startedAt, submitPayload, credentials, interpret,
}: {
  url: string | URL;
  init: RequestInit;
  options: CnHttpOptions;
  startedAt: Date;
  submitPayload: Record<string, unknown>;
  credentials: readonly string[];
  interpret: (body: Record<string, unknown> | undefined) => Reply;
}): Promise<ProviderSubmitResult> {
  const clock = options.clock ?? Date.now;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  const redact = (value: string | null) => {
    if (value === null || credentials.some((credential) => credential && value.includes(credential))) {
      return null;
    }
    return value;
  };
  let httpStatus: number | null = null;
  let providerCode: string | null = null;
  let providerRequestId: string | null = null;
  let failure: ProviderFailure | undefined;
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      ...init,
      signal: controller.signal,
      redirect: 'manual',
    });
    httpStatus = response.status;
    const reply = interpret(object(parseJson(await response.text())));
    providerCode = redact(reply.code);
    if (httpStatus === 429 || httpStatus >= 500) {
      failure = transient(httpStatus === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_UNAVAILABLE');
    } else if (httpStatus === 408) {
      failure = transient('PROVIDER_TIMEOUT');
    } else if (reply.failure) {
      failure = reply.failure;
    } else if (httpStatus === 401 || httpStatus === 403) {
      failure = permanent('provider');
    } else if (response.ok) {
      providerRequestId = redact(text(reply.id));
    }
    if (controller.signal.aborted) {
      providerRequestId = null;
      failure = transient('PROVIDER_TIMEOUT');
    }
  } catch (error) {
    const timeout = controller.signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
    failure = timeout ? transient('PROVIDER_TIMEOUT') : unknownOutcome;
  } finally {
    clearTimeout(timer);
  }

  const audit = {
    httpStatus,
    providerCode,
    providerMessage: null,
    submitPayload,
    // 不保存任意代理/供应商回显，只存显式选出的结果字段。
    responseBody: httpStatus === null ? null : JSON.stringify({ providerCode, providerRequestId }),
    startedAt,
    finishedAt: new Date(clock()),
  };
  return providerRequestId !== null
    ? { ...audit, accepted: true, providerRequestId }
    : { ...audit, accepted: false, providerRequestId: null, failure: failure ?? unknownOutcome };
}

export function templateAudit(mobile: string, templateId: string, parameterCount: number) {
  return { mobile: maskMobile(mobile), templateId: maskSensitive(templateId), parameterCount };
}

export function messageAudit(mobile: string, requestId: string, content: string) {
  return { mobile: maskMobile(mobile), requestId: maskSensitive(requestId), contentLength: content.length };
}

export function reportDate(value: unknown): Date | null {
  const raw = text(value);
  if (!raw) {
    return null;
  }
  const localTime = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u;
  const timestamp = /^\d{10}$/u.test(raw) ? Number(raw) * 1_000 : /^\d{13}$/u.test(raw) ? Number(raw) : null;
  const normalized = localTime.test(raw) ? `${raw.replace(' ', 'T')}+08:00` : raw;
  const date = timestamp === null ? new Date(normalized) : new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date : null;
}

function reportPhone(value: unknown): string | null {
  const raw = text(value);
  if (!raw) {
    return null;
  }
  const china = raw.replace(/^\+?86/u, '');
  const phone = domesticMobilePattern.test(china) ? china : raw;
  return mobileSchema.safeParse(phone).success ? phone : null;
}

export function statusFromReport(value: unknown): ProviderDeliveryReport['deliveryStatus'] | null {
  const status = text(value)?.toUpperCase();
  if (!status) {
    return null;
  }
  if (['SUCCESS', 'DELIVRD', 'DELIVERED'].includes(status)) {
    return 'delivered';
  }
  if (['PENDING', 'ACCEPTED', 'ENROUTE'].includes(status)) {
    return 'pending';
  }
  return 'failed';
}

export function deliveryReports(body: unknown, fields: (record: Record<string, unknown>) => {
  id: unknown;
  phone: unknown;
  status: ProviderDeliveryReport['deliveryStatus'] | null;
  time: unknown;
  count?: unknown;
  detail?: unknown;
}): ProviderDeliveryReport[] {
  const reports: ProviderDeliveryReport[] = [];
  for (const entry of Array.isArray(body) ? body : [body]) {
    const record = object(entry);
    if (!record) {
      continue;
    }
    const { id, phone, status, time, count, detail } = fields(record);
    const providerRequestId = text(id);
    const mobile = reportPhone(phone);
    if (!providerRequestId || !mobile || !status) {
      continue;
    }
    const smsCount = Number(text(count));
    const description = text(detail);
    reports.push({
      providerRequestId,
      phone: mobile,
      deliveryStatus: status,
      receiveTime: reportDate(time),
      smsCount: Number.isSafeInteger(smsCount) && smsCount > 0 ? smsCount : 1,
      diffStatus: description ? [maskSensitive(description)] : [],
      rawPayload: { status, time: text(time), count: text(count) },
    });
  }
  return reports;
}

export function webhookBody(body: unknown, rawBody: string): unknown {
  // 优先无损解析，避免 JSON 路由已将大号流水数字舍入。
  return parseJson(rawBody) ?? body;
}
