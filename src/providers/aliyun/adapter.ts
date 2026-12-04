import { randomUUID } from 'node:crypto';
import { deliveryReports, hmacSha256, permanent, sha256, submitCnRequest, templateAudit, text, transient, webhookBody } from '../cn-http.ts';
import type { CnHttpOptions } from '../cn-http.ts';
import type { ProviderSubmitInput, ProviderSubmitResult, ProviderWebhookInput, SmsProvider } from '../types.ts';

export interface AliyunSmsOptions extends CnHttpOptions {
  accessKeyId: string;
  accessKeySecret: string;
  defaultSignName: string;
}

function encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function signAliyunRequest({ url, accessKeyId, accessKeySecret, date, nonce }: {
  url: URL;
  accessKeyId: string;
  accessKeySecret: string;
  date: string;
  nonce: string;
}) {
  const algorithm = 'ACS3-HMAC-SHA256';
  const headers = {
    host: url.host,
    'x-acs-action': 'SendSms',
    'x-acs-content-sha256': sha256(''),
    'x-acs-date': date,
    'x-acs-signature-nonce': nonce,
    'x-acs-version': '2017-05-25',
  };
  const entries = Object.entries(headers).sort(([a], [b]) => compare(a, b));
  const canonicalHeaders = entries.map(([key, value]) => `${key}:${value.trim()}\n`).join('');
  const signedHeaders = entries.map(([key]) => key).join(';');
  const canonicalQuery = Array.from(url.searchParams, ([key, value]) => [encode(key), encode(value)] as const)
    .sort(([ak, av], [bk, bv]) => compare(ak, bk) || compare(av, bv))
    .map(([key, value]) => `${key}=${value}`).join('&');
  const canonicalPath = url.pathname.split('/').map((segment) => encode(decodeURIComponent(segment))).join('/');
  const canonicalRequest = ['POST', canonicalPath, canonicalQuery, canonicalHeaders, signedHeaders, headers['x-acs-content-sha256']].join('\n');
  const signature = hmacSha256(accessKeySecret, `${algorithm}\n${sha256(canonicalRequest)}`).toString('hex');
  const authorization = `${algorithm} Credential=${accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`;
  return { canonicalRequest, signature, canonicalQuery, headers: { ...headers, Authorization: authorization } };
}

export class AliyunSmsProvider implements SmsProvider {
  readonly name = 'aliyun';
  readonly displayName = 'Aliyun SMS';
  readonly capabilities = { supportsDeliveryWebhook: true, supportsDeliveryPull: false, supportsInternational: true };
  private readonly options: AliyunSmsOptions;

  constructor(options: AliyunSmsOptions) {
    this.options = options;
  }

  async submit(input: ProviderSubmitInput): Promise<ProviderSubmitResult> {
    const startedAt = new Date((this.options.clock ?? Date.now)());
    const url = new URL(this.options.endpoint ?? 'https://dysmsapi.aliyuncs.com');
    const templateId = input.providerTemplateId ?? input.templateCode;
    url.searchParams.set('PhoneNumbers', input.mobile);
    url.searchParams.set('SignName', input.signName ?? this.options.defaultSignName);
    url.searchParams.set('TemplateCode', templateId);
    url.searchParams.set('TemplateParam', JSON.stringify(input.vars));
    const { headers, canonicalQuery } = signAliyunRequest({
      url,
      accessKeyId: this.options.accessKeyId,
      accessKeySecret: this.options.accessKeySecret,
      date: startedAt.toISOString().replace(/\.\d{3}Z$/u, 'Z'),
      nonce: randomUUID(),
    });
    url.search = canonicalQuery;
    return submitCnRequest({
      url, init: { method: 'POST', headers }, options: this.options, startedAt,
      submitPayload: templateAudit(input.mobile, templateId, Object.keys(input.vars).length),
      credentials: [this.options.accessKeyId, this.options.accessKeySecret],
      interpret(body) {
        const code = text(body?.Code);
        if (code === 'OK') {
          return { code, id: body?.BizId };
        }
        if (code && /(?:THROTTL|BUSINESS_LIMIT|SYSTEM_ERROR|SYSTEM_BUSY|SERVICE_UNAVAILABLE|REQUESTTIMEOUT)/iu.test(code)) {
          return { code, failure: transient() };
        }
        if (code && /TEMPLATE/iu.test(code)) {
          return { code, failure: permanent('template') };
        }
        if (code && /(?:OUT_OF_SERVICE|AMOUNT_NOT_ENOUGH|ACCESSKEY|SIGNATURE|FORBIDDEN|UNAUTHORIZED)/iu.test(code)) {
          return { code, failure: permanent('provider') };
        }
        return { code };
      },
    });
  }

  async parseDeliveryWebhook({ body, rawBody }: ProviderWebhookInput) {
    return deliveryReports(webhookBody(body, rawBody), (report) => ({
      id: report.biz_id,
      phone: report.phone_number,
      status: report.success === true ? 'delivered' : report.success === false ? 'failed' : null,
      time: report.report_time,
      count: report.sms_size,
      detail: report.err_code,
    }));
  }
}
