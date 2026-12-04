import { createHash, createHmac } from "node:crypto";
import type {
  ProviderSubmitInput,
  ProviderSubmitResult,
  SmsProvider,
} from "../types.ts";
import { failure, type HttpOptions, request } from "../global-http.ts";

interface AwsOptions extends HttpOptions {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  senderId?: string;
  smsType?: "Transactional" | "Promotional";
}
function hmac(
  key: Buffer | string,
  value: string,
  encoding?: "hex",
): Buffer | string {
  const result = createHmac("sha256", key).update(value).digest();
  return encoding === "hex" ? result.toString("hex") : result;
}
export function signAwsV4Request(
  options: {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    date: Date;
  },
): {
  headers: Record<string, string>;
  canonicalRequest: string;
  stringToSign: string;
  authorization: string;
} {
  const url = new URL(options.url);
  const date = options.date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = date.slice(0, 8);
  const headers = Object.fromEntries(
    Object.entries(options.headers).map((
      [key, value],
    ) => [key.toLowerCase(), value.trim()]),
  );
  headers.host = url.host;
  headers["x-amz-date"] = date;
  if (options.sessionToken) {
    headers["x-amz-security-token"] = options.sessionToken;
  }
  const signedHeaders = Object.keys(headers).sort().join(";");
  const canonicalHeaders = Object.keys(headers).sort().map((key) =>
    `${key}:${headers[key]}\n`
  ).join("");
  const canonicalRequest = [
    options.method,
    url.pathname || "/",
    url.searchParams.toString(),
    canonicalHeaders,
    signedHeaders,
    createHash("sha256").update(options.body).digest("hex"),
  ].join("\n");
  const scope = `${day}/${options.region}/sns/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    date,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const kDate = hmac(`AWS4${options.secretAccessKey}`, day) as Buffer;
  const kRegion = hmac(kDate, options.region) as Buffer;
  const kService = hmac(kRegion, "sns") as Buffer;
  const kSigning = hmac(kService, "aws4_request") as Buffer;
  const signature = (hmac(kSigning, stringToSign) as Buffer).toString("hex");
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${options.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return {
    headers: { ...headers, authorization },
    canonicalRequest,
    stringToSign,
    authorization,
  };
}
export class AwsSnsSmsProvider implements SmsProvider {
  readonly name = "aws-sns";
  readonly displayName = "AWS SNS SMS";
  readonly capabilities = {
    supportsDeliveryWebhook: false,
    supportsDeliveryPull: false,
    supportsInternational: true,
  };
  private readonly options: AwsOptions;
  constructor(options: AwsOptions) {
    this.options = options;
  }
  async submit(input: ProviderSubmitInput): Promise<ProviderSubmitResult> {
    const clock = this.options.clock ?? Date.now;
    const startedAt = new Date(clock());
    const number = /^\d{11}$/.test(input.mobile)
      ? `+86${input.mobile}`
      : input.mobile;
    const body = new URLSearchParams({
      Action: "Publish",
      Version: "2010-03-31",
      PhoneNumber: number,
      Message: input.content,
    });
    if (this.options.senderId) {
      body.set("MessageAttributes.entry.1.Name", "AWS.SNS.SMS.SenderID");
      body.set("MessageAttributes.entry.1.Value.DataType", "String");
      body.set(
        "MessageAttributes.entry.1.Value.StringValue",
        this.options.senderId,
      );
    }
    if (this.options.smsType) {
      const index = this.options.senderId ? "2" : "1";
      body.set(`MessageAttributes.entry.${index}.Name`, "AWS.SNS.SMS.SMSType");
      body.set(`MessageAttributes.entry.${index}.Value.DataType`, "String");
      body.set(
        `MessageAttributes.entry.${index}.Value.StringValue`,
        this.options.smsType,
      );
    }
    const url = this.options.endpoint ??
      `https://sns.${this.options.region}.amazonaws.com/`;
    const signed = signAwsV4Request({
      method: "POST",
      url,
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: body.toString(),
      region: this.options.region,
      accessKeyId: this.options.accessKeyId,
      secretAccessKey: this.options.secretAccessKey,
      sessionToken: this.options.sessionToken,
      date: startedAt,
    });
    try {
      const response = await request(this.options.fetchImpl ?? fetch, url, {
        method: "POST",
        headers: signed.headers,
        body,
      }, this.options.timeoutMs ?? 10000);
      const text = await response.text();
      const id = /<MessageId>([^<]+)<\/MessageId>/.exec(text)?.[1];
      const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ??
        String(response.status);
      const message = /<Message>([^<]+)<\/Message>/.exec(text)?.[1] ??
        "Provider request failed";
      const finishedAt = new Date(clock());
      if (response.ok && id) {
        return {
          accepted: true,
          providerRequestId: id,
          httpStatus: response.status,
          providerCode: null,
          providerMessage: null,
          responseBody: text,
          submitPayload: { PhoneNumber: number, Message: input.content },
          startedAt,
          finishedAt,
        };
      }
      const transient = response.status === 429 || response.status >= 500 ||
        ["Throttled", "InternalError"].includes(code);
      return {
        accepted: false,
        providerRequestId: null,
        httpStatus: response.status,
        providerCode: code,
        providerMessage: message,
        responseBody: text,
        submitPayload: { PhoneNumber: number, Message: input.content },
        startedAt,
        finishedAt,
        failure: failure(code, transient, response.status, message),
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
        submitPayload: { PhoneNumber: number, Message: input.content },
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
}
