import { Hono } from 'hono';
import { z } from 'zod';
import type { RequestContext } from '../middlewares/request-context.ts';
import { requestStatuses } from '../repositories/types.ts';
import { pullControl, pullOptions } from '../services/delivery-pull-coordinator.ts';
import { queryRequestSchema, sendRequestSchema } from '../services/security-service.ts';
import { identifierSchema } from '../utils/validation.ts';

const message = z.object({
  requestId: identifierSchema,
  templateCode: identifierSchema,
  mobileMasked: z.string(),
  status: z.enum(requestStatuses),
  providerName: z.string().nullable(),
  providerRequestId: z.string().nullable(),
  acceptedAt: z.iso.datetime().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  provider: z.string().nullable().optional(),
});
const delivery = z.object({
  deliveryStatus: z.string(),
  receiveTime: z.iso.datetime().nullable(),
  smsCount: z.number(),
});
const error = z.object({
  ok: z.literal(false),
  success: z.literal(false).optional(),
  code: z.string(),
  message: z.string(),
  requestId: identifierSchema,
  retryable: z.boolean().optional(),
  action: z.enum(['FIX_REQUEST', 'WAIT_AND_QUERY', 'RETRY_LATER', 'PAUSE_AND_POLL', 'CHECK_PROVIDER']).optional(),
  retryAfterSeconds: z.number().int().positive().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

function schema(value: z.ZodType) {
  const { $schema, ...json } = z.toJSONSchema(value, { io: 'input' });
  return json;
}

function content(value: z.ZodType) {
  return { 'application/json': { schema: schema(value) } };
}

function response(description: string, value: z.ZodType) {
  return { description, content: content(value) };
}

function success(data: z.ZodType) {
  return z.object({
    ok: z.literal(true),
    success: z.literal(true).optional(),
    message: z.string().optional(),
    code: z.string(),
    requestId: identifierSchema,
    data,
  });
}

function parameter(name: string, location: 'header' | 'path', value: z.ZodType) {
  return { name, in: location, required: true, schema: schema(value) };
}

const rateLimit = {
  ...response('Rate limit reached', error),
  headers: { 'Retry-After': { schema: { type: 'integer', minimum: 1 } } },
};

const protocolHeader = {
  name: 'X-Gateway-Protocol',
  in: 'header',
  required: false,
  schema: { type: 'string', enum: ['v2'] },
  description: 'Select the standard response envelope.',
};
const adminSecurity = [{ adminSession: [] }];
const pullState = z.object({
  providerName: z.string(),
  enabled: z.boolean(),
  minIntervalMs: z.number().int(),
  lastPulledAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime().nullable(),
});
const adminResult = (data: z.ZodType) => z.object({ ok: z.literal(true), data });
const spec = {
  openapi: '3.1.0',
  info: { title: 'SMS Gateway', version: '1.0.0' },
  components: { securitySchemes: { adminSession: { type: 'apiKey', in: 'cookie', name: 'sms_admin_session' } } },
  paths: {
    '/api/admin/readiness': {
      get: {
        summary: 'Probe storage and read canonical configuration digest and consumer state',
        security: adminSecurity,
        responses: {
          200: response(
            'Ready',
            adminResult(
              z.object({
                partnerCount: z.number(),
                templateCount: z.number(),
                configSha256: z.string(),
                providers: z.array(z.object({}).passthrough()),
                circuitBreakers: z.record(z.string(), z.unknown()),
                pullState: z.array(pullState),
              }),
            ),
          ),
          401: response('Admin session required', error),
        },
      },
    },
    '/api/admin/providers/{name}/pull-control': {
      post: {
        summary: 'Persist pull consumer ownership and minimum interval',
        security: adminSecurity,
        parameters: [parameter('name', 'path', identifierSchema)],
        requestBody: { required: true, content: content(pullControl) },
        responses: {
          200: response('Consumer configuration', adminResult(pullState)),
          400: response('Invalid control', error),
          401: response('Admin session required', error),
          403: response('Forbidden', error),
          404: response('Unsupported provider', error),
        },
      },
    },
    '/api/admin/providers/{name}/pull-reports': {
      post: {
        summary: 'Claim cooldown and pull a batch',
        security: adminSecurity,
        parameters: [parameter('name', 'path', identifierSchema)],
        requestBody: { required: true, content: content(pullOptions) },
        responses: {
          200: response(
            'Batch reconciled',
            adminResult(z.object({ received: z.number(), upserted: z.number(), unmatched: z.number() })),
          ),
          409: response('PULL_CONSUMER_DISABLED or PULL_IN_PROGRESS', error),
          429: response('PULL_COOLDOWN_ACTIVE', error),
          401: response('Admin session required', error),
          403: response('Forbidden', error),
        },
      },
    },
    '/healthz': {
      get: {
        summary: 'Read process and channel status',
        responses: {
          200: response(
            'Process is running',
            z.object({
              ok: z.literal(true),
              status: z.literal('ok'),
              storageDriver: z.enum(['memory', 'sqlite', 'postgres']),
              defaultProvider: z.string(),
              providers: z.array(
                z.object({
                  name: z.string(),
                  displayName: z.string(),
                  capabilities: z.object({
                    supportsDeliveryWebhook: z.boolean(),
                    supportsDeliveryPull: z.boolean(),
                    supportsInternational: z.boolean(),
                  }),
                }),
              ),
              circuitBreakers: z.record(z.string(), z.unknown()),
            }),
          ),
        },
      },
    },
    '/api/v1/messages/send': {
      post: {
        summary: 'Submit an authenticated SMS',
        description:
          'Sign the recursively key-sorted compact JSON body (excluding signature) using HMAC-SHA256. Timestamp is in Unix seconds. Allowlisted legacy clients may sign the documented query-string form only when provider is absent. Compatibility errors include success:false; TIMESTAMP_EXPIRED (400), SIGNATURE_INVALID (401), TEMPLATE_VARS_INVALID (400).',
        parameters: [protocolHeader],
        requestBody: { required: true, content: content(sendRequestSchema) },
        responses: {
          200: response('Accepted for submission', success(message)),
          202: response('Previous submission is pending', success(message)),
          400: response('Invalid input', error),
          401: response('Invalid credentials or signature window', error),
          403: response('Source IP is not allowed', error),
          404: response('Template or provider is unavailable', error),
          409: response('Nonce replay, request ID conflict or previous failure', error),
          413: response('Request body exceeds the size limit', error),
          429: rateLimit,
          502: response('Unknown provider outcome', error),
          503: response('Provider or gateway throttled or unavailable', error),
        },
      },
    },
    '/api/v1/messages/{requestId}': {
      get: {
        summary: 'Read an application-owned message and delivery status',
        description:
          'Sign compact sorted JSON over appId, timestamp (Unix seconds), nonce, requestId and operation="query" using HMAC-SHA256.',
        parameters: [
          protocolHeader,
          parameter('requestId', 'path', queryRequestSchema.shape.requestId),
          parameter('X-App-Id', 'header', queryRequestSchema.shape.appId),
          parameter('X-Timestamp', 'header', queryRequestSchema.shape.timestamp),
          parameter('X-Nonce', 'header', queryRequestSchema.shape.nonce),
          parameter('X-Signature', 'header', queryRequestSchema.shape.signature),
        ],
        responses: {
          200: response('Message found', success(message.extend({ delivery: delivery.nullable() }))),
          400: response('Invalid request or missing authentication headers', error),
          401: response('Invalid credentials or signature window', error),
          403: response('Source IP is not allowed', error),
          404: response('Message not found', error),
          409: response('Nonce replay', error),
          429: rateLimit,
        },
      },
    },
    '/api/v1/webhooks/delivery/{provider}': {
      post: {
        summary: 'Ingest provider-specific delivery receipts',
        description:
          'When DELIVERY_WEBHOOK_SECRET is configured, provide the token in the header or query. Provider-specific signature requirements still apply.',
        parameters: [
          parameter('provider', 'path', identifierSchema),
          { name: 'x-webhook-token', in: 'header', schema: { type: 'string' } },
          { name: 'token', in: 'query', schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: {
            ...content(z.unknown()),
            'application/x-www-form-urlencoded': { schema: schema(z.record(z.string(), z.string())) },
          },
        },
        responses: {
          200: response(
            'Delivery receipts processed',
            success(
              z.object({
                received: z.number().int(),
                upserted: z.number().int(),
                unmatched: z.number().int(),
              }),
            ),
          ),
          400: response('Invalid receipt payload', error),
          401: response('Invalid webhook token or provider signature', error),
          404: response('Provider not found or webhook unsupported', error),
          413: response('Request body exceeds the size limit', error),
          429: rateLimit,
        },
      },
    },
  },
};

export function openApiRoutes() {
  const router = new Hono<RequestContext>();
  router.get('/openapi.json', (context) => context.json(spec));
  return router;
}
