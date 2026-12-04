import type {
  ProviderDeliveryReport,
  ProviderSubmitInput,
  ProviderSubmitResult,
  ProviderWebhookInput,
  SmsProvider,
} from "../types.ts";
import {
  failure,
  getPath,
  type HttpOptions,
  readResponseBody,
  redact,
  request,
} from "../global-http.ts";
export interface WebhookProviderConfig extends HttpOptions {
  url: string;
  endpoint?: string;
  method?: "POST" | "GET";
  contentType?: "json" | "form";
  headers?: Record<string, string>;
  bodyTemplate: Record<string, unknown>;
  secretFields?: string[];
  supportsInternational?: boolean;
  responseMapping?: {
    successPath?: string;
    successValues?: Array<string | number | boolean>;
    requestIdPath?: string;
    errorCodePath?: string;
    errorMessagePath?: string;
    permanentErrorCodes?: string[];
    transientErrorCodes?: string[];
  };
  webhookMapping?: {
    providerRequestIdPath?: string;
    phonePath?: string;
    statusPath?: string;
    receiveTimePath?: string;
    smsCountPath?: string;
  };
}
const defaults = [
  "password",
  "secret",
  "token",
  "apikey",
  "api_key",
  "apiSecret",
  "authorization",
];
export function createCustomFormWebhookPreset(
  options: {
    url: string;
    bodyTemplate: Record<string, unknown>;
    headers?: Record<string, string>;
  },
): WebhookProviderConfig {
  return {
    ...options,
    method: "POST",
    contentType: "form",
    responseMapping: {
      successPath: "code",
      successValues: [0, "0", true],
      requestIdPath: "data.id",
    },
    supportsInternational: true,
  };
}
function interpolate(value: unknown, input: ProviderSubmitInput): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => interpolate(item, input));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map((
        [key, item],
      ) => [key, interpolate(item, input)]),
    );
  }
  if (typeof value !== "string") return value;
  const values: Record<string, unknown> = {
    mobile: input.mobile,
    content: input.content,
    requestId: input.requestId,
    templateCode: input.templateCode,
    providerTemplateId: input.providerTemplateId,
    signName: input.signName,
    appId: input.appId,
  };
  return value.replace(
    /\{\{(vars\.)?([^}]+)\}\}/g,
    (_match, vars: string | undefined, key: string) =>
      String(vars ? input.vars[key] ?? "" : values[key] ?? ""),
  );
}
export class WebhookSmsProvider implements SmsProvider {
  readonly name = "webhook";
  readonly displayName = "Generic HTTP Webhook SMS";
  readonly capabilities;
  private readonly config: WebhookProviderConfig;
  constructor(config: WebhookProviderConfig) {
    this.config = config;
    this.capabilities = {
      supportsDeliveryWebhook: true,
      supportsDeliveryPull: false,
      supportsInternational: Boolean(config.supportsInternational),
    };
  }
  async submit(input: ProviderSubmitInput): Promise<ProviderSubmitResult> {
    const clock = this.config.clock ?? Date.now;
    const startedAt = new Date(clock());
    const payloadValue = interpolate(this.config.bodyTemplate, input);
    const payload = payloadValue && typeof payloadValue === "object" &&
        !Array.isArray(payloadValue)
      ? payloadValue as Record<string, unknown>
      : {};
    const headers = Object.fromEntries(
      Object.entries(this.config.headers ?? {}).map((
        [key, value],
      ) => [key, String(interpolate(value, input))]),
    );
    const form = new URLSearchParams();
    if (this.config.contentType === "form") {
      for (const [key, value] of Object.entries(payload)) {
        form.set(key, String(value));
      }
    } else headers["content-type"] ??= "application/json";
    const method = this.config.method ?? "POST";
    try {
      const response = await request(
        this.config.fetchImpl ?? fetch,
        this.config.endpoint ?? this.config.url,
        {
          method,
          headers,
          body: method === "GET"
            ? undefined
            : this.config.contentType === "form"
            ? form
            : JSON.stringify(payload),
        },
        this.config.timeoutMs ?? 10000,
      );
      const text = await response.text();
      const data = readResponseBody(text);
      const mapping = this.config.responseMapping ?? {};
      const code = String(
        getPath(data, mapping.errorCodePath) ?? response.status,
      );
      const message = String(
        getPath(data, mapping.errorMessagePath) ?? "Provider request failed",
      );
      const successValue = mapping.successPath
        ? (mapping.successValues ?? []).some((value) =>
          value === getPath(data, mapping.successPath)
        )
        : response.ok;
      const accepted = response.ok && successValue;
      const providerRequestId = String(
        getPath(data, mapping.requestIdPath) ?? `webhook-${input.requestId}`,
      );
      const finishedAt = new Date(clock());
      if (accepted) {
        return {
          accepted: true,
          providerRequestId,
          httpStatus: response.status,
          providerCode: code,
          providerMessage: null,
          responseBody: text,
          submitPayload: redact(payload, [
            ...defaults,
            ...(this.config.secretFields ?? []),
          ]) as Record<string, unknown>,
          startedAt,
          finishedAt,
        };
      }
      const transient = mapping.transientErrorCodes?.includes(code) ||
        response.status === 429 || response.status >= 500;
      const permanent = mapping.permanentErrorCodes?.includes(code);
      return {
        accepted: false,
        providerRequestId: null,
        httpStatus: response.status,
        providerCode: code,
        providerMessage: message,
        responseBody: text,
        submitPayload: redact(payload, [
          ...defaults,
          ...(this.config.secretFields ?? []),
        ]) as Record<string, unknown>,
        startedAt,
        finishedAt,
        failure: failure(
          code,
          permanent ? false : Boolean(transient),
          response.status,
          message,
        ),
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
        submitPayload: redact(payload, [
          ...defaults,
          ...(this.config.secretFields ?? []),
        ]) as Record<string, unknown>,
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
    const mapping = this.config.webhookMapping ?? {};
    const id = getPath(body, mapping.providerRequestIdPath);
    const phone = getPath(body, mapping.phonePath);
    const state = String(getPath(body, mapping.statusPath) ?? "").toLowerCase();
    return [{
      providerRequestId: String(id ?? ""),
      phone: String(phone ?? ""),
      deliveryStatus: state === "delivered"
        ? "delivered"
        : state === "failed" || state === "rejected"
        ? "failed"
        : "pending",
      receiveTime: typeof getPath(body, mapping.receiveTimePath) === "string"
        ? new Date(String(getPath(body, mapping.receiveTimePath)))
        : null,
      smsCount: Number(getPath(body, mapping.smsCountPath)) || 1,
      diffStatus: [],
      rawPayload: body && typeof body === "object"
        ? body as Record<string, unknown>
        : { value: body },
    }];
  }
}
