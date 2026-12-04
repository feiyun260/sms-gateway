import assert from "node:assert/strict";
import test from "node:test";
import { TwilioSmsProvider } from "../../src/providers/twilio/adapter.ts";
import { AwsSnsSmsProvider } from "../../src/providers/aws-sns/adapter.ts";
import { VonageSmsProvider } from "../../src/providers/vonage/adapter.ts";
import { WebhookSmsProvider } from "../../src/providers/webhook/adapter.ts";

const input = {
  requestId: "req-1",
  appId: "app-1",
  templateCode: "notice",
  mobile: "13800138000",
  vars: { code: "1234" },
  content: "Hello",
  signName: null,
  providerTemplateId: null,
};

test("Twilio submits basic-auth form request and parses delivery reports", async () => {
  let request: Request | undefined;
  const provider = new TwilioSmsProvider({
    accountSid: "test-account-sid",
    authToken: "test-auth-token",
    from: "13800138000",
    fetchImpl: async (url, init) => {
      request = new Request(url, init);
      return Response.json({ sid: "SM-test" });
    },
  });
  const result = await provider.submit(input);
  assert.equal(result.accepted, true);
  assert.equal(
    request?.headers.get("authorization"),
    `Basic ${
      Buffer.from("test-account-sid:test-auth-token").toString("base64")
    }`,
  );
  assert.equal((await request?.text())?.includes("Body=Hello"), true);
  const reports = await provider.parseDeliveryWebhook!({
    headers: {},
    body: {
      MessageSid: "SM-test",
      To: input.mobile,
      MessageStatus: "delivered",
    },
    rawBody: "",
  });
  assert.equal(reports[0]?.deliveryStatus, "delivered");
  const undelivered = await provider.parseDeliveryWebhook!({
    headers: {},
    body: {
      MessageSid: "SM-test",
      To: input.mobile,
      MessageStatus: "undelivered",
    },
    rawBody: "",
  });
  assert.equal(undelivered[0]?.deliveryStatus, "failed");
});

test("AWS SNS signs and submits a publish request", async () => {
  let request: Request | undefined;
  const provider = new AwsSnsSmsProvider({
    region: "us-east-1",
    accessKeyId: "test-aws-key",
    secretAccessKey: "test-secret",
    clock: () => Date.UTC(2026, 0, 1),
    fetchImpl: async (url, init) => {
      request = new Request(url, init);
      return new Response(
        "<PublishResponse><PublishResult><MessageId>msg-1</MessageId></PublishResult></PublishResponse>",
        { status: 200 },
      );
    },
  });
  const result = await provider.submit({ ...input, mobile: "13800138000" });
  assert.equal(result.accepted, true);
  assert.match(await request!.text(), /PhoneNumber=%2B8613800138000/);
  assert.match(request!.headers.get("authorization") ?? "", /AWS4-HMAC-SHA256/);
});

test("Vonage chooses unicode and excludes credentials from audit payload", async () => {
  let body = "";
  const provider = new VonageSmsProvider({
    apiKey: "test-key",
    apiSecret: "test-secret",
    from: "Demo",
    fetchImpl: async (_url, init) => {
      body = String(init?.body);
      return Response.json({
        messages: [{ status: "0", "message-id": "msg-2" }],
      });
    },
  });
  const result = await provider.submit({ ...input, content: "你好" });
  assert.equal(result.accepted, true);
  assert.equal(JSON.parse(body).type, "unicode");
  assert.equal(
    JSON.stringify(result.submitPayload).includes("test-secret"),
    false,
  );
});

test("Webhook provider renders templates, masks secrets and parses mapped delivery reports", async () => {
  let body = "";
  const provider = new WebhookSmsProvider({
    url: "https://example.invalid/sms",
    bodyTemplate: {
      recipient: "{{mobile}}",
      content: "{{content}}",
      code: "{{vars.code}}",
      token: "hidden",
    },
    responseMapping: {
      successPath: "data.ok",
      successValues: [true],
      requestIdPath: "data.id",
    },
    webhookMapping: {
      providerRequestIdPath: "id",
      phonePath: "phone",
      statusPath: "status",
    },
    fetchImpl: async (_url, init) => {
      body = String(init?.body);
      return Response.json({ data: { ok: true, id: "msg-3" } });
    },
  });
  const result = await provider.submit(input);
  assert.equal(result.accepted, true);
  assert.equal(JSON.parse(body).code, "1234");
  assert.equal(JSON.stringify(result.submitPayload).includes("hidden"), false);
  const reports = await provider.parseDeliveryWebhook!({
    headers: {},
    body: { id: "msg-3", phone: input.mobile, status: "delivered" },
    rawBody: "",
  });
  assert.equal(reports[0]?.providerRequestId, "msg-3");
});
