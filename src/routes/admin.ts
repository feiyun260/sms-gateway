import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { AppEnv } from '../config/env.ts';
import type { RequestContext } from '../middlewares/request-context.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import { requestStatuses } from '../repositories/types.ts';
import type { GatewayRepositories, MessageRequest } from '../repositories/types.ts';
import { canonicalJson } from '../utils/canonical-json.ts';
import {pullControl,pullOptions,type DeliveryPullCoordinator} from '../services/delivery-pull-coordinator.ts';
import { AdminSessionService } from '../services/admin-session-service.ts';
import type { MessageService } from '../services/message-service.ts';
import type { ProviderHealthGate } from '../services/provider-health-gate.ts';
import { FixedWindowRateLimiter } from '../services/rate-limiter.ts';
import { sendRequestSchema } from '../services/security-service.ts';
import { AppError, clientError, toAppError } from '../utils/app-error.ts';
import { maskMobile, maskSensitive } from '../utils/masking.ts';
import { signMessageRequest } from '../utils/signature.ts';
import { identifierSchema } from '../utils/validation.ts';

interface AdminDependencies {
  env: AppEnv;
  repositories: GatewayRepositories;
  registry: ProviderRegistry;
  messages: MessageService;
  health: ProviderHealthGate;
  clock: () => number;
  pullCoordinator:DeliveryPullCoordinator;
}

type Session = NonNullable<ReturnType<AdminSessionService['parseCookie']>>;
type AdminContext = RequestContext & { Variables: { adminSession: Session } };
type RedactText = (value: string | null) => string | null;

const credentialsSchema = z.strictObject({
  username: z.string().max(512),
  password: z.string().max(4096),
});
const pauseSchema = z.strictObject({ paused: z.boolean() });
const testSendSchema = sendRequestSchema.pick({
  appId: true,
  templateCode: true,
  mobile: true,
  vars: true,
  provider: true,
});
const hoursSchema = z.enum(['24', '168', '720']).default('24').transform(Number);
const messagesQuerySchema = z.object({
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(1).max(200)).default(50),
  appId: identifierSchema.optional(),
  providerName: identifierSchema.optional(),
  status: z.enum(requestStatuses).optional(),
  query: z.string().trim().max(128).optional(),
});

const adminPage = new URL('../../public/admin/index.html', import.meta.url);

export async function serveAdminPage(context: Context<RequestContext>) {
  const nonce = randomUUID();
  const page = await readFile(adminPage, 'utf8');
  context.header('X-Frame-Options', 'DENY');
  context.header('X-Content-Type-Options', 'nosniff');
  context.header('Referrer-Policy', 'same-origin');
  context.header('Cache-Control', 'no-store');
  context.header('Content-Security-Policy', [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '));
  return context.html(page.replaceAll('__ADMIN_CSP_NONCE__', nonce));
}

function unauthorized() {
  return clientError(401, 'ADMIN_UNAUTHORIZED', 'Valid administrator credentials or session required');
}

function requestOrigin(context: Context<AdminContext>, trustProxy: boolean): URL {
  const url = new URL(context.req.url);
  const forwarded = context.req.header('X-Forwarded-Proto');
  const protocol = trustProxy && (forwarded === 'https' || forwarded === 'http')
    ? forwarded
    : url.protocol.slice(0, -1);
  try {
    const host = context.req.header('Host') ?? url.host;
    if (!/^(?:[a-z\d.-]+|\[[a-f\d:]+\])(?::\d+)?$/i.test(host)) {
      throw new Error('Invalid request host');
    }
    return new URL(`${protocol}://${host}`);
  } catch {
    throw clientError(400, 'INVALID_REQUEST', 'Invalid request host');
  }
}

function checkWriteOrigin(context: Context<AdminContext>, expected: string) {
  const origin = context.req.header('Origin');
  if (origin !== undefined) {
    if (origin === expected) {
      return;
    }
  } else {
    const referer = context.req.header('Referer');
    const fetchSite = context.req.header('Sec-Fetch-Site');
    if (referer !== undefined) {
      if (URL.parse(referer)?.origin === expected) {
        return;
      }
    } else if (fetchSite === undefined || fetchSite === 'same-origin') {
      // CLI clients do not send browser provenance headers.
      return;
    }
  }
  throw clientError(403, 'ADMIN_CSRF_FORBIDDEN', 'Administrator writes must come from the same origin');
}

async function readJson(context: Context<AdminContext>): Promise<unknown> {
  if (context.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw clientError(415, 'INVALID_REQUEST', 'Content-Type must be application/json');
  }
  try {
    return await context.req.json();
  } catch {
    throw clientError(400, 'INVALID_REQUEST', 'Request body is not valid JSON');
  }
}

function publicSession({ username, expiresAt }: Session) {
  return { username, expiresAt };
}

function redactText(secrets: string[], mobile?: string): RedactText {
  const digits = mobile?.replace(/^\+/, '');
  const privateValues = secrets.filter(Boolean).sort((a, b) => b.length - a.length);
  return (value) => {
    if (value === null) {
      return null;
    }
    for (const secret of privateValues) {
      value = value.replaceAll(secret, '[REDACTED]');
    }
    if (digits && mobile) {
      value = value.replaceAll(mobile, maskMobile(mobile));
      value = value.replaceAll(digits, maskMobile(mobile));
    }
    return String(maskSensitive(value));
  };
}

function publicMessage(row: MessageRequest, redact: RedactText) {
  return {
    requestId: redact(row.requestId),
    appId: redact(row.appId),
    templateCode: redact(row.templateCode),
    mobileMasked: maskMobile(row.mobile),
    providerName: redact(row.providerName),
    providerRequestId: redact(row.providerRequestId),
    status: row.status,
    errorCode: redact(row.errorCode),
    errorMessage: redact(row.errorMessage),
    acceptedAt: row.acceptedAt,
    createdAt: row.createdAt,
  };
}

function publicProviderBody(body: string, redact: RedactText) {
  // Provider bodies may contain arbitrary credentials, PII or non-JSON text.
  // Expose only recognized protocol metadata; the original stays in storage.
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object') {
      const fields = Object.entries(parsed).filter(([key, value]) => (
        ['code', 'providerCode', 'providerRequestId'].includes(key)
        && (typeof value === 'string' || typeof value === 'number')
      ));
      if (fields.length > 0) {
        return Object.fromEntries(fields.map(([key, value]) => [key, redact(String(value))]));
      }
    }
  } catch {
    // Unstructured provider bodies are never sent to the console.
  }
  return '[REDACTED]';
}

export function adminRoutes({ env, repositories, registry, messages, health, clock, pullCoordinator }: AdminDependencies) {
  const routes = new Hono<AdminContext>();
  const sessions = new AdminSessionService(env, clock);
  const loginRate = new FixedWindowRateLimiter(env.IP_RATE_LIMIT_MAX, env.IP_RATE_LIMIT_WINDOW_MS, clock);
  const revoked = new Map<string, number>();
  const providerSnapshots = () => {
    const snapshot = health.snapshot();
    return registry.list().map((provider) => ({ ...provider, health: snapshot[provider.name] }));
  };
  const { partnerRepository, templateRepository, requestRepository, attemptRepository,
    deliveryReportRepository, providerResponseLogRepository } = repositories;
  const secrets = (partners: { appSecret: string }[]) => [
    env.ADMIN_PASSWORD,
    env.ADMIN_SESSION_SECRET,
    ...partners.map(({ appSecret }) => appSecret),
  ];

  routes.use('*', async (context, next) => {
    context.header('Cache-Control', 'no-store');
    context.header('X-Content-Type-Options', 'nosniff');
    const isLogin = context.req.method === 'POST' && context.req.path === '/api/admin/auth/login';
    if (!isLogin) {
      const session = sessions.parseCookie(context.req.header('Cookie'));
      if (!session || revoked.has(session.id)) {
        throw unauthorized();
      }
      context.set('adminSession', session);
    }
    if (context.req.method === 'POST') {
      checkWriteOrigin(context, requestOrigin(context, env.TRUST_PROXY).origin);
    }
    await next();
  });

  routes.use('*', bodyLimit({
    maxSize: 256 * 1024,
    onError: () => {
      throw clientError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
    },
  }));

  routes.post('/auth/login', async (context) => {
    loginRate.consume(context.get('clientIp') ?? 'unknown');
    const { username, password } = credentialsSchema.parse(await readJson(context));
    const secure = env.NODE_ENV === 'production' || requestOrigin(context, env.TRUST_PROXY).protocol === 'https:';
    const cookie = sessions.login(username, password, secure);
    const session = sessions.parseCookie(cookie);
    if (!cookie || !session) {
      throw unauthorized();
    }
    context.header('Set-Cookie', cookie);
    return context.json({ ok: true, data: publicSession(session) });
  });

  routes.post('/auth/logout', (context) => {
    const { id, expiresAt } = context.get('adminSession');
    for (const [key, expiry] of revoked) {
      if (expiry <= clock()) {
        revoked.delete(key);
      }
    }
    revoked.set(id, expiresAt);
    const secure = env.NODE_ENV === 'production' || requestOrigin(context, env.TRUST_PROXY).protocol === 'https:';
    context.header('Set-Cookie', sessions.clearCookie(secure));
    return context.json({ ok: true });
  });

  routes.get('/auth/me', (context) => context.json({ ok: true, data: publicSession(context.get('adminSession')) }));

  routes.get('/readiness', async context=>{
    const [partners,templates,pullState]=await Promise.all([partnerRepository.listAll(),templateRepository.listAll(),pullCoordinator.snapshot()]);
    const byKey=(a:string,b:string)=>a<b?-1:a>b?1:0;
    const config={partners:partners.map(({id,createdAt,updatedAt,allowlistIps,...p})=>({...p,allowlistIps:[...allowlistIps].sort()})).sort((a,b)=>byKey(a.appId,b.appId)),
      templates:templates.map(({id,createdAt,updatedAt,...t})=>t).sort((a,b)=>byKey(a.templateCode,b.templateCode))};
    return context.json({ok:true,data:{partnerCount:partners.length,templateCount:templates.length,configSha256:createHash('sha256').update(canonicalJson(config)).digest('hex'),providers:registry.list(),circuitBreakers:health.snapshot(),pullState}});
  });
  routes.post('/providers/:name/pull-control',async context=>context.json({ok:true,data:await pullCoordinator.control(identifierSchema.parse(context.req.param('name')),pullControl.parse(await readJson(context)))}));
  routes.post('/providers/:name/pull-reports',async context=>{
    const {limit}=pullOptions.parse(await readJson(context));
    return context.json({ok:true,data:await pullCoordinator.pull(identifierSchema.parse(context.req.param('name')),limit)});
  });

  routes.get('/overview', async (context) => {
    const rangeHours = hoursSchema.parse(context.req.query('hours'));
    // Repository ranges are half-open; include the current clock tick.
    const until = clock() + 1;
    const range = { since: new Date(until - rangeHours * 3600 * 1000), until: new Date(until) };
    const rankedRange = { ...range, limit: 10 };
    const [statuses, byApp, errors, failedTemplates, partners] = await Promise.all([
      requestRepository.summarizeByStatus(range),
      requestRepository.summarizeByApp(range),
      requestRepository.summarizeErrorCodes(rankedRange),
      requestRepository.summarizeFailedTemplatesByApp(rankedRange),
      partnerRepository.listAll(),
    ]);
    const redact = redactText(secrets(partners));
    const counts = new Map(statuses.map(({ status, total }) => [status, total]));
    const total = statuses.reduce((sum, status) => sum + status.total, 0);
    const accepted = counts.get('accepted') ?? 0;
    return context.json({
      ok: true,
      data: {
        rangeHours,
        storageDriver: env.STORAGE_DRIVER,
        defaultProvider: env.SMS_PROVIDER,
        summary: {
          total,
          accepted,
          submitFailed: counts.get('submit_failed') ?? 0,
          rejected: counts.get('rejected') ?? 0,
          received: counts.get('received') ?? 0,
          successRate: total ? accepted / total : 0,
        },
        byApp,
        topErrors: errors.map((entry) => ({ ...entry, errorCode: redact(entry.errorCode) })),
        failedTemplates,
        providers: providerSnapshots(),
      },
    });
  });

  routes.get('/messages', async (context) => {
    const queries = Object.fromEntries(Object.entries(context.req.query()).filter(([, value]) => value !== ''));
    const query = messagesQuerySchema.parse(queries);
    const [rows, partners] = await Promise.all([requestRepository.listRecent(query), partnerRepository.listAll()]);
    const privateValues = secrets(partners);
    const data = rows.map((row) => publicMessage(row, redactText(privateValues, row.mobile)));
    return context.json({ ok: true, data });
  });

  routes.get('/messages/:requestId', async (context) => {
    const requestId = identifierSchema.parse(context.req.param('requestId'));
    const row = await requestRepository.findByRequestId(requestId);
    if (!row) {
      throw clientError(404, 'MESSAGE_NOT_FOUND', 'Message was not found');
    }
    const [attempts, logs, delivery, partners] = await Promise.all([
      attemptRepository.findByRequestId(requestId),
      providerResponseLogRepository.findByRequestId(requestId),
      deliveryReportRepository.findLatestByRequestId(requestId),
      partnerRepository.listAll(),
    ]);
    const variableValues = Object.values(row.varsJson).map(String).filter(Boolean);
    const redact = redactText([...secrets(partners), ...variableValues], row.mobile);
    return context.json({
      ok: true,
      data: {
        ...publicMessage(row, redact),
        contentLength: row.renderedContent?.length ?? null,
        attempts: attempts.map((attempt) => ({
          attemptNo: attempt.attemptNo,
          providerName: redact(attempt.providerName),
          httpStatus: attempt.httpStatus,
          providerCode: redact(attempt.providerCode),
          providerMessage: redact(attempt.providerMessage),
          providerRequestId: redact(attempt.providerRequestId),
          resultStatus: attempt.resultStatus,
          startedAt: attempt.startedAt,
          finishedAt: attempt.finishedAt,
        })),
        providerResponseLogs: logs.map((log) => ({
          providerName: redact(log.providerName),
          httpStatus: log.httpStatus,
          responseBody: publicProviderBody(log.responseBody, redact),
          createdAt: log.createdAt,
        })),
        delivery: delivery ? {
          providerName: redact(delivery.providerName),
          providerRequestId: redact(delivery.providerRequestId),
          mobileMasked: maskMobile(delivery.phone),
          deliveryStatus: redact(delivery.deliveryStatus),
          receiveTime: delivery.receiveTime,
          smsCount: delivery.smsCount,
        } : null,
      },
    });
  });

  routes.get('/config', async (context) => {
    const [partners, templates] = await Promise.all([partnerRepository.listAll(), templateRepository.listAll()]);
    const redact = redactText(secrets(partners));
    const data = {
      apps: partners.map(({ appId, appName, defaultProvider, status, allowlistIps, remark }) => ({
        appId, appName, defaultProvider, status, allowlistIps, remark: redact(remark),
      })),
      templates: templates.map(({
        templateCode, templateName, contentPattern, signName, signatureMode, providerName, varsSchema, status,
      }) => ({
        templateCode, templateName, contentPattern, signName, signatureMode, providerName, varsSchema, status,
      })),
    };
    return context.json({ ok: true, data });
  });

  routes.post('/providers/:name/pause', async (context) => {
    const name = identifierSchema.parse(context.req.param('name'));
    registry.get(name);
    const { paused } = pauseSchema.parse(await readJson(context));
    health.setPaused(name, paused);
    return context.json({ ok: true, data: health.snapshot()[name] });
  });

  routes.post('/test-send', async (context) => {
    if (env.NODE_ENV === 'production') {
      throw clientError(403, 'ADMIN_TEST_SEND_DISABLED', 'Administrator test sending is disabled in production');
    }
    const raw = await readJson(context);
    // Pass the original variables to MessageService so its validation still
    // sees keys that Zod can strip when it normalizes the JSON record.
    const input = testSendSchema.parse(raw);
    const vars = raw && typeof raw === 'object' && 'vars' in raw ? raw.vars : input.vars;
    if (input.provider !== undefined) {
      registry.get(input.provider);
    }
    const partner = await partnerRepository.findByAppId(input.appId);
    if (!partner) {
      throw clientError(404, 'APP_NOT_FOUND', 'Application is not registered');
    }
    // Sign internally so SMS submissions still use the existing IP, nonce,
    // template, throttling, circuit breaker, and audit rules.
    const payload = {
      ...input,
      requestId: `admin-${randomUUID()}`,
      timestamp: Math.floor(clock() / 1000),
      nonce: randomUUID(),
    };
    const redact = redactText(secrets([partner]), input.mobile);
    try {
      const result = await messages.send({
        ...payload,
        vars,
        signature: signMessageRequest(payload, partner.appSecret),
      }, context.get('clientIp'));
      return context.json({
        ok: true,
        code: result.code,
        data: { ...result.data, providerRequestId: redact(result.data.providerRequestId) },
      }, result.code === 'PENDING' ? 202 : 200);
    } catch (error) {
      if (!(error instanceof AppError)) {
        throw error;
      }
      const recorded = await requestRepository.findByRequestId(payload.requestId);
      throw toAppError(error, {
        code: redact(error.code) ?? 'INTERNAL_ERROR',
        message: redact(error.message) ?? 'An internal error occurred',
        data: recorded ? { requestId: payload.requestId } : undefined,
      });
    }
  });

  return routes;
}
