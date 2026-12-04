import { deliveryReports, messageAudit, permanent, statusFromReport, submitCnRequest, text, transient, webhookBody } from '../cn-http.ts';
import type { CnHttpOptions } from '../cn-http.ts';
import type { ProviderSubmitInput, ProviderSubmitResult, ProviderWebhookInput, SmsProvider } from '../types.ts';

export interface ChuanglanSmsOptions extends CnHttpOptions {
  account: string;
  password: string;
}

function reportTime(value: unknown): unknown {
  const raw = text(value);
  const parts = raw && /^(\d{2}|\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(?:(\d{2}))?$/u.exec(raw);
  if (!parts) {
    return value;
  }
  const [, year, month, day, hour, minute, second = '00'] = parts;
  return `${year?.length === 2 ? `20${year}` : year}-${month}-${day}T${hour}:${minute}:${second}+08:00`;
}

export class ChuanglanSmsProvider implements SmsProvider {
  readonly name = 'chuanglan';
  readonly displayName = 'Chuanglan 253 SMS';
  readonly capabilities = { supportsDeliveryWebhook: true, supportsDeliveryPull: false, supportsInternational: false };
  private readonly options: ChuanglanSmsOptions;

  constructor(options: ChuanglanSmsOptions) {
    this.options = options;
  }

  async submit(input: ProviderSubmitInput): Promise<ProviderSubmitResult> {
    const startedAt = new Date((this.options.clock ?? Date.now)());
    const body = JSON.stringify({
      account: this.options.account,
      password: this.options.password,
      phone: input.mobile,
      msg: input.content,
      report: 'true',
      uid: input.requestId,
    });
    return submitCnRequest({
      url: this.options.endpoint ?? 'https://smssh1.253.com/msg/v1/send/json',
      options: this.options, startedAt,
      init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
      submitPayload: messageAudit(input.mobile, input.requestId, input.content),
      credentials: [this.options.account, this.options.password],
      interpret(body) {
        const code = text(body?.code);
        if (code === '0') {
          return { code, id: body?.msgId };
        }
        if (code && ['107', '113', '120'].includes(code)) {
          return { code, failure: transient() };
        }
        if (code && ['106', '114', '125'].includes(code)) {
          return { code, failure: permanent('template') };
        }
        if (code && ['101', '102', '103', '104', '108', '110', '111', '123'].includes(code)) {
          return { code, failure: permanent('provider') };
        }
        return { code };
      },
    });
  }

  async parseDeliveryWebhook({ body, rawBody }: ProviderWebhookInput) {
    return deliveryReports(webhookBody(body, rawBody), (report) => ({
      id: report.msgid,
      phone: report.mobile,
      status: statusFromReport(report.status),
      time: reportTime(report.reportTime),
      detail: report.statusDesc,
    }));
  }
}
