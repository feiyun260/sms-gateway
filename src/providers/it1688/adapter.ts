import { createHash } from 'node:crypto';
import { normalizePhone } from '../../utils/phone.ts';
import {
  messageAudit,
  object,
  parseJson,
  permanent,
  reportDate,
  text,
  transient,
  type CnHttpOptions,
} from '../cn-http.ts';
import type {
  ProviderDeliveryReportItem,
  ProviderFailure,
  ProviderSubmitInput,
  ProviderSubmitResult,
  SmsProvider,
} from '../types.ts';

const MAX_PG_INT = 2_147_483_647;
const md5 = (value: string) => createHash('md5').update(value).digest('hex');
const unknown = (code = 'PROVIDER_UNKNOWN'): ProviderFailure => ({
  code,
  failureClass: 'provider_unknown',
  action: 'WAIT_AND_QUERY',
  retryable: false,
});
const deliveryCodes: Record<string, NonNullable<ProviderDeliveryReportItem['deliveryStatus']>> = {
  DELIVRD: 'delivered',
  DELIVERED: 'delivered',
  SUCCESS: 'delivered',
  PENDING: 'pending',
  ACCEPTD: 'pending',
  ENROUTE: 'pending',
  UNDELIV: 'failed',
  EXPIRED: 'failed',
  REJECTD: 'failed',
  DELETED: 'failed',
  FAILED: 'failed',
};
function deliveryCode(value: unknown) {
  const key = text(value)?.toUpperCase();
  return key && Object.hasOwn(deliveryCodes, key) ? key : null;
}
function report(input: unknown): ProviderDeliveryReportItem {
  const row = object(input);
  const rawId = text(row?.msgId),
    phoneRaw = text(row?.phone);
  const providerRequestId = rawId && /^[\w.:-]{1,128}$/.test(rawId) ? rawId : null;
  const key = deliveryCode(row?.status);
  const deliveryStatus = key ? deliveryCodes[key] : null;
  const receiveTime = reportDate(row?.receiveTime),
    count = Number(text(row?.smsCount));
  const smsCount = Number.isSafeInteger(count) && count > 0 && count <= MAX_PG_INT ? count : 1;
  const diffStatus = Array.isArray(row?.diffStatus)
    ? row.diffStatus.map(deliveryCode).filter((s): s is string => s !== null)
    : [];
  return {
    providerRequestId,
    phoneRaw,
    deliveryStatus,
    receiveTime,
    smsCount,
    diffStatus,
    rawSummary: { status: key, diffStatus },
    parseStatus: !rawId
      ? 'missing_id'
      : !providerRequestId || !/^86(?:1[3-9]\d{9})$/.test(normalizePhone(phoneRaw) ?? '') || !deliveryStatus
        ? 'invalid_format'
        : 'parsed',
  };
}

function refusal(code: string | null, message: unknown): ProviderFailure | undefined {
  if (!code || code === '0') return;
  // Some API versions use the same nonzero status for several distinct refusal reasons.
  const reason = typeof message === 'string' ? message : '';
  if (
    ['ACCOUNT_DISABLED', 'INSUFFICIENT_BALANCE', 'AUTH_FAILED'].includes(code) ||
    /余额不足|欠费|[帐账][号户]已停用|鉴权失败|认证失败|用户名或密码错误/.test(reason)
  )
    return permanent('provider');
  if (
    ['TEMPLATE_BLOCKED', 'SIGNATURE_BLOCKED'].includes(code) ||
    /(?:模板|签名)(?:未报备|已禁用|被封禁|未审核)/.test(reason)
  )
    return permanent('template');
  if (code === 'RATE_LIMITED' || code === 'TEMPORARILY_REJECTED') return transient();
}

export class It1688SmsProvider implements SmsProvider {
  readonly name = 'it1688';
  readonly displayName = 'IT1688';
  readonly capabilities = {
    supportsDeliveryWebhook: false,
    supportsDeliveryPull: true,
    supportsInternational: false,
  };
  private readonly options: CnHttpOptions & {
    username: string;
    password: string;
    baseUrl: string;
  };
  constructor(options: It1688SmsProvider['options']) {
    this.options = options;
  }

  private async post(path: string, payload: Record<string, unknown>) {
    const { username, password, baseUrl, clock = Date.now, fetchImpl = fetch, timeoutMs = 10000 } = this.options;
    const timestamp = clock(),
      sign = md5(`${username}${timestamp}${md5(password)}`);
    const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/api/${path}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        userName: username,
        timestamp,
        sign,
        ...payload,
      }),
    });
    return { response, body: object(parseJson(await response.text())), sign };
  }

  async submit(input: ProviderSubmitInput): Promise<ProviderSubmitResult> {
    const clock = this.options.clock ?? Date.now,
      startedAt = new Date(clock());
    let httpStatus: number | null = null,
      providerCode: string | null = null,
      providerRequestId: string | null = null;
    let failure = unknown();
    try {
      const { response, body, sign } = await this.post('sendMessageMass', {
        content: input.content,
        phoneList: [input.mobile],
      });
      httpStatus = response.status;
      const safeField = (raw: unknown) => {
        const value = text(raw);
        return value &&
          /^[\w.:-]{1,128}$/.test(value) &&
          ![this.options.username, this.options.password, sign, input.mobile, input.content].some(
            (s) => s && value.includes(s),
          )
          ? value
          : null;
      };
      providerCode = safeField(body?.code);
      if (httpStatus === 429) {
        failure = refusal(providerCode, body?.message) ?? unknown();
      } else if (httpStatus !== 408 && httpStatus !== 504) {
        if (response.ok && providerCode === '0') {
          providerRequestId = safeField(body?.msgId);
          if (!providerRequestId) failure = unknown('PROVIDER_RECEIPT_MISSING');
        } else failure = refusal(providerCode, body?.message) ?? unknown();
      }
    } catch (err) {
      if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))
        failure = unknown('PROVIDER_TIMEOUT');
      else if (object(err)?.code === 'ECONNREFUSED' || object(object(err)?.cause)?.code === 'ECONNREFUSED')
        failure = transient();
    }
    const audit = {
      httpStatus,
      providerCode,
      providerMessage: null,
      startedAt,
      finishedAt: new Date(clock()),
      submitPayload: messageAudit(input.mobile, input.requestId, input.content),
      responseBody: httpStatus === null ? null : JSON.stringify({ providerCode, providerRequestId }),
    };
    return providerRequestId
      ? { ...audit, accepted: true, providerRequestId }
      : { ...audit, accepted: false, providerRequestId: null, failure };
  }

  async pullRawDeliveryReports({ limit = 500 } = {}) {
    const { response, body } = await this.post('getReport', { limit });
    if (!response.ok || text(body?.code) !== '0' || !Array.isArray(body?.data))
      throw new Error('Invalid delivery pull response');
    return body.data.map(report);
  }
}
