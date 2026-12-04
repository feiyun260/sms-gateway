import { createHash, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { RequestContext } from '../middlewares/request-context.ts';
import type { DeliveryReportService } from '../services/delivery-report-service.ts';
import type { MessageService } from '../services/message-service.ts';
import type { AppEnv } from '../config/env.ts';
import type { SecurityService } from '../services/security-service.ts';
import { clientError } from '../utils/app-error.ts';

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw clientError(400, 'INVALID_REQUEST', 'Invalid JSON body');
  }
}

function success<T>(context: Context<RequestContext>, code: string, data: T, status: 200 | 202 = 200) {
  if (context.get('compatibility') && data && typeof data === 'object' && 'providerName' in data) {
    return context.json(
      {
        ok: true,
        success: true,
        code,
        requestId: context.get('requestId'),
        message: code === 'OK' ? '查询成功' : '提交成功',
        data: {
          ...data,
          provider: data.providerName,
          errorMessage: ('errorMessage' in data && data.errorMessage) || '',
        },
      },
      status,
    );
  }
  return context.json({ ok: true, code, requestId: context.get('requestId'), data }, status);
}

function tokenDigest(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

export function apiV1Routes(
  messages: MessageService,
  security: SecurityService,
  delivery: DeliveryReportService,
  webhookSecret?: string,
  env?: AppEnv,
) {
  const router = new Hono<RequestContext>();
  const expectedToken = webhookSecret ? tokenDigest(webhookSecret) : undefined;
  router.use(
    '*',
    bodyLimit({
      maxSize: 256 * 1024,
      onError: () => {
        throw clientError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
      },
    }),
  );

  router.post('/messages/send', async (context) => {
    const result = await messages.send(
      parseJson(await context.req.text()),
      context.get('clientIp'),
      (appId, protocol) => {
        context.set('protocol', protocol);
        context.set('appId', appId);
        context.set('compatibility', context.get('compatibility') && protocol === 'legacy_v1');
      },
    );
    return success(context, result.code, result.data, result.code === 'PENDING' ? 202 : 200);
  });

  router.get('/messages/:requestId', async (context) => {
    const { appId, requestId } = await security.validateQuery(
      {
        requestId: context.req.param('requestId'),
        appId: context.req.header('X-App-Id'),
        timestamp: context.req.header('X-Timestamp'),
        nonce: context.req.header('X-Nonce'),
        signature: context.req.header('X-Signature'),
      },
      context.get('clientIp'),
    );
    const compat = context.get('compatibility') && env?.LEGACY_V1_COMPAT_APP_IDS.includes(appId);
    context.set('compatibility', compat);
    context.set('appId', appId);
    context.set('protocol', compat ? 'legacy_v1' : 'standard');
    const data = await messages.getMessage(requestId, appId);
    const protocolLogger = (await import('../utils/logger.ts')).createLogger(env!);
    protocolLogger('info', 'protocol_usage', {
      appId,
      route: '/api/v1/messages/:requestId',
      protocol: compat ? 'legacy_v1' : 'standard',
      outcome: 'success',
    });
    if (context.get('compatibility') && data.providerName !== null) {
      const compatData = { ...data, provider: data.providerName, errorMessage: data.errorMessage ?? '' };
      const { providerName: _providerName, ...rest } = compatData;
      return context.json({
        ok: true,
        success: true,
        code: 'OK',
        requestId: context.get('requestId'),
        message: '查询成功',
        data: rest,
      });
    }
    return success(context, 'OK', data);
  });

  router.post('/webhooks/delivery/:provider', async (context) => {
    const providerName = context.req.param('provider');
    const provider = delivery.getWebhookProvider(providerName);
    if (
      env?.NODE_ENV === 'production' &&
      !expectedToken &&
      !(provider.name === 'twilio' && Boolean(env.TWILIO_WEBHOOK_URL))
    ) {
      throw clientError(503, 'WEBHOOK_AUTH_REQUIRED', 'Delivery webhook authentication is required');
    }
    if (expectedToken) {
      const token = context.req.header('x-webhook-token') ?? context.req.query('token');
      if (token === undefined || !timingSafeEqual(tokenDigest(token), expectedToken)) {
        throw clientError(401, 'INVALID_WEBHOOK_TOKEN', 'Invalid webhook token');
      }
    }

    const rawBody = await context.req.text();
    const mediaType = context.req.header('content-type')?.split(';', 1)[0].trim().toLowerCase();
    const body =
      mediaType === 'application/x-www-form-urlencoded'
        ? Object.fromEntries(new URLSearchParams(rawBody))
        : parseJson(rawBody);
    const result = await delivery.handleWebhook(context.req.param('provider'), {
      rawBody,
      body,
      headers: context.req.header(),
    });
    return success(context, 'OK', result);
  });
  return router;
}
