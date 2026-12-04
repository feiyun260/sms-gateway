import { deliveryReports, firstObject, hmacSha256, object, permanent, sha256, statusFromReport, submitCnRequest, templateAudit, templateValues, text, transient, webhookBody, e164Mobile } from '../cn-http.ts';
import type { CnHttpOptions } from '../cn-http.ts';
import type { ProviderSubmitInput, ProviderSubmitResult, ProviderWebhookInput, SmsProvider } from '../types.ts';

export interface TencentSmsOptions extends CnHttpOptions {
  secretId: string;
  secretKey: string;
  smsSdkAppId: string;
  region: string;
  defaultSignName?: string;
  templateParamOrder?: readonly string[];
}

export function signTencentRequest({ url, body, secretId, secretKey, timestamp }: {
  url: URL;
  body: string;
  secretId: string;
  secretKey: string;
  timestamp: number;
}) {
  const algorithm = 'TC3-HMAC-SHA256';
  const date = new Date(timestamp * 1_000).toISOString().slice(0, 10);
  const scope = `${date}/sms/tc3_request`;
  const contentType = 'application/json; charset=utf-8';
  const canonicalHeaders = `content-type:${contentType}\nhost:${url.host}\nx-tc-action:sendsms\n`;
  const signedHeaders = 'content-type;host;x-tc-action';
  const canonicalRequest = ['POST', url.pathname, url.search.slice(1), canonicalHeaders, signedHeaders, sha256(body)].join('\n');
  const toSign = [algorithm, timestamp, scope, sha256(canonicalRequest)].join('\n');
  const dateKey = hmacSha256(`TC3${secretKey}`, date);
  const serviceKey = hmacSha256(dateKey, 'sms');
  const signingKey = hmacSha256(serviceKey, 'tc3_request');
  const signature = hmacSha256(signingKey, toSign).toString('hex');
  const authorization = `${algorithm} Credential=${secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return {
    canonicalRequest,
    signature,
    headers: {
      'Content-Type': contentType,
      Host: url.host,
      'X-TC-Action': 'SendSms',
      'X-TC-Version': '2021-01-11',
      'X-TC-Timestamp': String(timestamp),
      Authorization: authorization,
    },
  };
}

export class TencentSmsProvider implements SmsProvider {
  readonly name = 'tencent';
  readonly displayName = 'Tencent Cloud SMS';
  readonly capabilities = { supportsDeliveryWebhook: true, supportsDeliveryPull: false, supportsInternational: true };
  private readonly options: TencentSmsOptions;

  constructor(options: TencentSmsOptions) {
    this.options = options;
  }

  async submit(input: ProviderSubmitInput): Promise<ProviderSubmitResult> {
    const startedAt = new Date((this.options.clock ?? Date.now)());
    const url = new URL(this.options.endpoint ?? 'https://sms.tencentcloudapi.com');
    const templateId = input.providerTemplateId ?? input.templateCode;
    const params = templateValues(input.vars, this.options.templateParamOrder);
    const body = JSON.stringify({
      SmsSdkAppId: this.options.smsSdkAppId,
      SignName: input.signName ?? this.options.defaultSignName ?? '',
      TemplateId: templateId,
      PhoneNumberSet: [e164Mobile(input.mobile)],
      TemplateParamSet: params,
    });
    const { headers } = signTencentRequest({
      url, body, secretId: this.options.secretId, secretKey: this.options.secretKey,
      timestamp: Math.floor(startedAt.getTime() / 1_000),
    });
    return submitCnRequest({
      url, startedAt, options: this.options,
      init: { method: 'POST', headers: { ...headers, 'X-TC-Region': this.options.region }, body },
      submitPayload: templateAudit(input.mobile, templateId, params.length),
      credentials: [this.options.secretId, this.options.secretKey],
      interpret(body) {
        const response = object(body?.Response);
        const error = object(response?.Error);
        const status = firstObject(response?.SendStatusSet);
        const code = text(error ? error.Code : status?.Code);
        if (!error && code === 'Ok') {
          return { code, id: status?.SerialNo };
        }
        if (code && /^(?:AuthFailure|UnauthorizedOperation)\b/u.test(code)) {
          return { code, failure: permanent('provider') };
        }
        if (code && /(?:LimitExceeded|FrequencyLimit|Timeout|InternalError|ServiceUnavailable|ServerError)/iu.test(code)) {
          return { code, failure: transient() };
        }
        if (code && /Template/iu.test(code)) {
          return { code, failure: permanent('template') };
        }
        if (code && /(?:Balance|Arrears|Sign|Unauthorized|SdkAppId)/iu.test(code)) {
          return { code, failure: permanent('provider') };
        }
        return { code };
      },
    });
  }

  async parseDeliveryWebhook({ body, rawBody }: ProviderWebhookInput) {
    return deliveryReports(webhookBody(body, rawBody), (report) => ({
      id: report.sid,
      phone: report.mobile,
      status: statusFromReport(report.report_status),
      time: report.user_receive_time,
      detail: report.errmsg,
    }));
  }
}
