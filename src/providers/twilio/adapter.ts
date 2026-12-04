import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError } from "../../utils/app-error.ts";
import type {
  ProviderDeliveryReport,
  ProviderSubmitInput,
  ProviderSubmitResult,
  ProviderWebhookInput,
  SmsProvider,
} from "../types.ts";
import { failure, type HttpOptions, request } from "../global-http.ts";

interface TwilioOptions extends HttpOptions {
  accountSid: string;
  authToken: string;
  from?: string;
  messagingServiceSid?: string;
  webhookUrl?: string;
}
export function computeTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
): string {
  const data = Object.keys(params).sort().map((key) => key + params[key]).join(
    "",
  );
  return createHmac("sha1", authToken).update(url + data).digest("base64");
}
export class TwilioSmsProvider implements SmsProvider {
  readonly name = "twilio";
  readonly displayName = "Twilio SMS";
  readonly capabilities = {
    supportsDeliveryWebhook: true,
    supportsDeliveryPull: false,
    supportsInternational: true,
  };
  private readonly options: TwilioOptions;
  constructor(options: TwilioOptions) {
    this.options = options;
  }
  async submit(input: ProviderSubmitInput): Promise<ProviderSubmitResult> {
    const clock = this.options.clock ?? Date.now;
    const startedAt = new Date(clock());
    const payload = new URLSearchParams({
      To: input.mobile,
      Body: input.content,
    });
    if (this.options.messagingServiceSid) {
      payload.set("MessagingServiceSid", this.options.messagingServiceSid);
    } else if (this.options.from) payload.set("From", this.options.from);
    if (this.options.webhookUrl) {
      payload.set("StatusCallback", this.options.webhookUrl);
    }
    try {
      const response = await request(
        this.options.fetchImpl ?? fetch,
        this.options.endpoint ??
          `https://api.twilio.com/2010-04-01/Accounts/${
            encodeURIComponent(this.options.accountSid)
          }/Messages.json`,
        {
          method: "POST",
          headers: {
            authorization: `Basic ${
              Buffer.from(
                `${this.options.accountSid}:${this.options.authToken}`,
              ).toString("base64")
            }`,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: payload,
        },
        this.options.timeoutMs ?? 10000,
      );
      const text = await response.text();
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(text) as Record<string, unknown>;
      } catch { /* malformed response */ }
      const finishedAt = new Date(clock());
      if (response.ok && typeof data.sid === "string") {
        return {
          accepted: true,
          providerRequestId: data.sid,
          httpStatus: response.status,
          providerCode: null,
          providerMessage: null,
          responseBody: text,
          submitPayload: { To: input.mobile, Body: input.content },
          startedAt,
          finishedAt,
        };
      }
      const code = String(data.code ?? response.status);
      const transient = response.status === 429 || response.status >= 500 ||
        ["20429", "30001"].includes(code);
      const retryAfter = Number(response.headers.get("retry-after"));
      const err = failure(
        code,
        transient,
        response.status,
        String(data.message ?? "Provider request failed"),
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
      );
      return {
        accepted: false,
        providerRequestId: null,
        httpStatus: response.status,
        providerCode: code,
        providerMessage: String(data.message ?? "Provider request failed"),
        responseBody: text,
        submitPayload: { To: input.mobile, Body: input.content },
        startedAt,
        finishedAt,
        failure: err,
      };
    } catch (error) {
      const finishedAt = new Date(clock());
      const timedOut = error instanceof Error && error.name === "AbortError";
      return {
        accepted: false,
        providerRequestId: null,
        httpStatus: null,
        providerCode: timedOut ? "PROVIDER_TIMEOUT" : "PROVIDER_UNAVAILABLE",
        providerMessage: "Provider request failed",
        responseBody: null,
        submitPayload: { To: input.mobile, Body: input.content },
        startedAt,
        finishedAt,
        failure: failure(
          timedOut ? "PROVIDER_TIMEOUT" : "PROVIDER_UNAVAILABLE",
          true,
          null,
          "Provider request failed",
        ),
      };
    }
  }
  async parseDeliveryWebhook(
    input: ProviderWebhookInput,
  ): Promise<ProviderDeliveryReport[]> {
    const body = input.body && typeof input.body === "object"
      ? input.body as Record<string, unknown>
      : {};
    if (this.options.webhookUrl) {
      const params = Object.fromEntries(
        Object.entries(body).map(([key, value]) => [key, String(value)]),
      );
      const expected = Buffer.from(
        computeTwilioSignature(
          this.options.authToken,
          this.options.webhookUrl,
          params,
        ),
      );
      const received = Buffer.from(
        input.headers["x-twilio-signature"] ??
          input.headers["X-Twilio-Signature"] ?? "",
      );
      if (
        expected.length !== received.length ||
        !timingSafeEqual(expected, received)
      ) {
        throw new AppError(
          401,
          "INVALID_WEBHOOK_SIGNATURE",
          "Invalid webhook signature",
        );
      }
    }
    const status = String(body.MessageStatus ?? "");
    return [{
      providerRequestId: String(body.MessageSid ?? ""),
      phone: String(body.To ?? ""),
      deliveryStatus: status === "delivered"
        ? "delivered"
        : status === "failed" || status === "undelivered" || body.ErrorCode
        ? "failed"
        : "pending",
      receiveTime: null,
      smsCount: Number(body.NumSegments) || 1,
      diffStatus: [],
      rawPayload: body,
    }];
  }
}
