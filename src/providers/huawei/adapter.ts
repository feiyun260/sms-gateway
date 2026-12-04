import { createHash, randomBytes } from 'node:crypto';
import { deliveryReports, e164Mobile, firstObject, permanent, statusFromReport, submitCnRequest, templateAudit, templateValues, text, transient, webhookBody } from '../cn-http.ts';
import type { CnHttpOptions } from '../cn-http.ts';
import type { ProviderSubmitInput, ProviderSubmitResult, ProviderWebhookInput, SmsProvider } from '../types.ts';

export interface HuaweiSmsOptions extends CnHttpOptions {
  appKey: string;
  appSecret: string;
  sender: string;
  endpoint: string;
  defaultSignName?: string;
  statusCallback?: string;
  templateParamOrder?: readonly string[];
}

export function createHuaweiWsseHeader(appKey: string, appSecret: string, nonce: string, created: string): string {
  const digest = createHash('sha256').update(nonce + created + appSecret).digest('base64');
  return `UsernameToken Username="${appKey}",PasswordDigest="${digest}",Nonce="${nonce}",Created="${created}"`;
}

export class HuaweiSmsProvider implements SmsProvider {
  readonly name = 'huawei';
  readonly displayName = 'Huawei Cloud SMS';
  readonly capabilities = { supportsDeliveryWebhook: true, supportsDeliveryPull: false, supportsInternational: true };
  private readonly options: HuaweiSmsOptions;

  constructor(options: HuaweiSmsOptions) {
    this.options = options;
  }

  async submit(input: ProviderSubmitInput): Promise<ProviderSubmitResult> {
    const startedAt = new Date((this.options.clock ?? Date.now)());
    const templateId = input.providerTemplateId ?? input.templateCode;
    const params = templateValues(input.vars, this.options.templateParamOrder);
    const form = new URLSearchParams({
      from: this.options.sender,
      to: e164Mobile(input.mobile),
      templateId,
      templateParas: JSON.stringify(params),
    });
    const signature = input.signName ?? this.options.defaultSignName;
    if (signature) {
      form.set('signature', signature);
    }
    if (this.options.statusCallback) {
      form.set('statusCallback', this.options.statusCallback);
    }
    const created = startedAt.toISOString().replace(/\.\d{3}Z$/u, 'Z');
    const wsse = createHuaweiWsseHeader(this.options.appKey, this.options.appSecret, randomBytes(16).toString('hex'), created);
    return submitCnRequest({
      url: this.options.endpoint, options: this.options, startedAt,
      init: {
        method: 'POST',
        headers: {
          Authorization: 'WSSE realm="SDP",profile="UsernameToken",type="Appkey"',
          'X-WSSE': wsse,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      },
      submitPayload: templateAudit(input.mobile, templateId, params.length),
      credentials: [this.options.appKey, this.options.appSecret],
      interpret(body) {
        const result = firstObject(body?.result);
        const topCode = text(body?.code);
        const code = topCode === '000000' ? text(result?.status) ?? topCode : topCode;
        if (topCode === '000000' && text(result?.status) === '000000') {
          return { code, id: result?.smsMsgId };
        }
        if (code && /^(?:E000001|E000501|E000513|E000517)$|(?:LIMIT|BUSY|TIMEOUT)/iu.test(code)) {
          return { code, failure: transient() };
        }
        if (code && /^(?:E000510|E000511)$|TEMPLATE/iu.test(code)) {
          return { code, failure: permanent('template') };
        }
        if (code && /^E00010\d$/u.test(code)) {
          return { code, failure: permanent('provider') };
        }
        return { code };
      },
    });
  }

  async parseDeliveryWebhook({ body, rawBody }: ProviderWebhookInput) {
    return deliveryReports(webhookBody(body, rawBody), (report) => ({
      id: report.smsMsgId,
      phone: report.to,
      status: statusFromReport(report.status),
      time: report.updateTime,
      count: report.total,
    }));
  }
}
