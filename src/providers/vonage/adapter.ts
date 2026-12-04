import type {
  ProviderDeliveryReport,
  ProviderSubmitInput,
  ProviderSubmitResult,
  ProviderWebhookInput,
  SmsProvider,
} from "../types.ts";
import { failure, type HttpOptions, request } from "../global-http.ts";
interface VonageOptions extends HttpOptions {
  apiKey: string;
  apiSecret: string;
  from: string;
}
export class VonageSmsProvider implements SmsProvider {
  readonly name = "vonage";
  readonly displayName = "Vonage SMS";
  readonly capabilities = {
    supportsDeliveryWebhook: true,
    supportsDeliveryPull: false,
    supportsInternational: true,
  };
  private readonly options: VonageOptions;
  constructor(options: VonageOptions) {
    this.options = options;
  }
  async submit(input: ProviderSubmitInput): Promise<ProviderSubmitResult> {
    const clock = this.options.clock ?? Date.now;
    const startedAt = new Date(clock());
    const body = {
      api_key: this.options.apiKey,
      api_secret: this.options.apiSecret,
      from: this.options.from,
      to: input.mobile.replace(/^\+/, ""),
      text: input.content,
      "client-ref": input.requestId,
      type: /[^\x00-\x7F]/.test(input.content) ? "unicode" : "text",
    };
    try {
      const response = await request(
        this.options.fetchImpl ?? fetch,
        this.options.endpoint ?? "https://rest.nexmo.com/sms/json",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        this.options.timeoutMs ?? 10000,
      );
      const text = await response.text();
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(text) as Record<string, unknown>;
      } catch { /* malformed response */ }
      const messages = Array.isArray(data.messages) ? data.messages : [];
      const item = messages[0] as Record<string, unknown> | undefined;
      const status = String(item?.status ?? response.status);
      const id = item?.["message-id"];
      const finishedAt = new Date(clock());
      if (response.ok && status === "0" && typeof id === "string") {
        return {
          accepted: true,
          providerRequestId: id,
          httpStatus: response.status,
          providerCode: "0",
          providerMessage: null,
          responseBody: text,
          submitPayload: { to: body.to, from: body.from, text: body.text },
          startedAt,
          finishedAt,
        };
      }
      const transient = response.status === 429 || response.status >= 500 ||
        status === "1" || status === "5";
      const msg = String(item?.["error-text"] ?? "Provider request failed");
      return {
        accepted: false,
        providerRequestId: null,
        httpStatus: response.status,
        providerCode: status,
        providerMessage: msg,
        responseBody: text,
        submitPayload: { to: body.to, from: body.from, text: body.text },
        startedAt,
        finishedAt,
        failure: failure(status, transient, response.status, msg),
      };
    } catch (error) {
      const timeout = error instanceof Error && error.name === "AbortError";
      return {
        accepted: false,
        providerRequestId: null,
        httpStatus: null,
        providerCode: timeout ? "PROVIDER_TIMEOUT" : "PROVIDER_UNAVAILABLE",
        providerMessage: "Provider request failed",
        responseBody: null,
        submitPayload: { to: body.to, from: body.from, text: body.text },
        startedAt,
        finishedAt: new Date(clock()),
        failure: failure(
          timeout ? "PROVIDER_TIMEOUT" : "PROVIDER_UNAVAILABLE",
          true,
          null,
          "Provider request failed",
        ),
      };
    }
  }
  async parseDeliveryWebhook(
    { body }: ProviderWebhookInput,
  ): Promise<ProviderDeliveryReport[]> {
    const item = body && typeof body === "object"
      ? body as Record<string, unknown>
      : {};
    const status = String(item.status ?? "");
    return [{
      providerRequestId: String(item.messageId ?? ""),
      phone: String(item.msisdn ?? ""),
      deliveryStatus: status === "delivered"
        ? "delivered"
        : status && status !== "accepted"
        ? "failed"
        : "pending",
      receiveTime: typeof item["message-timestamp"] === "string"
        ? new Date(String(item["message-timestamp"]))
        : null,
      smsCount: 1,
      diffStatus: item["err-code"] ? [item["err-code"]] : [],
      rawPayload: item,
    }];
  }
}
