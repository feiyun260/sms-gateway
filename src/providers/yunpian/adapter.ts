import { deliveryReports, messageAudit, object, parseJson, permanent, statusFromReport, submitCnRequest, text, transient, webhookBody } from '../cn-http.ts';
import type { CnHttpOptions } from '../cn-http.ts';
import type { ProviderSubmitInput, ProviderSubmitResult, ProviderWebhookInput, SmsProvider } from '../types.ts';

export interface YunpianSmsOptions extends CnHttpOptions {
  apiKey: string;
}

function decodeStatuses(body: unknown): unknown {
  if (Array.isArray(body)) {
    return body;
  }
  const statuses = typeof body === 'string'
    ? new URLSearchParams(body).get('sms_status') ?? body
    : object(body)?.sms_status;
  if (typeof statuses !== 'string') {
    return statuses;
  }
  const parsed = parseJson(statuses);
  if (parsed !== undefined) {
    return parsed;
  }
  try {
    return parseJson(decodeURIComponent(statuses));
  } catch {
    return undefined;
  }
}

export class YunpianSmsProvider implements SmsProvider {
  readonly name = 'yunpian';
  readonly displayName = 'Yunpian SMS';
  readonly capabilities = { supportsDeliveryWebhook: true, supportsDeliveryPull: false, supportsInternational: true };
  private readonly options: YunpianSmsOptions;

  constructor(options: YunpianSmsOptions) {
    this.options = options;
  }

  async submit(input: ProviderSubmitInput): Promise<ProviderSubmitResult> {
    const startedAt = new Date((this.options.clock ?? Date.now)());
    const form = new URLSearchParams({ apikey: this.options.apiKey, mobile: input.mobile, text: input.content });
    if (input.requestId) {
      form.set('uid', input.requestId);
    }
    return submitCnRequest({
      url: this.options.endpoint ?? 'https://sms.yunpian.com/v2/sms/single_send.json',
      options: this.options, startedAt,
      init: { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() },
      submitPayload: messageAudit(input.mobile, input.requestId, input.content),
      credentials: [this.options.apiKey],
      interpret(body) {
        const code = text(body?.code);
        if (code === '0') {
          return { code, id: body?.sid };
        }
        if (code && ['8', '9', '17', '22', '33'].includes(code)) {
          return { code, failure: transient('PROVIDER_RATE_LIMITED') };
        }
        if (code && ['5', '7'].includes(code)) {
          return { code, failure: permanent('template') };
        }
        if (code && ['1', '2', '3'].includes(code)) {
          return { code, failure: permanent('provider') };
        }
        return { code };
      },
    });
  }

  async parseDeliveryWebhook({ body, rawBody }: ProviderWebhookInput) {
    return deliveryReports(decodeStatuses(webhookBody(body, rawBody) ?? rawBody), (report) => ({
      id: report.sid,
      phone: report.mobile,
      status: statusFromReport(report.report_status),
      time: report.user_receive_time,
      detail: report.error_msg,
    }));
  }
}
