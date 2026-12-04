import type { AppEnv } from '../config/env.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type {
  ProviderFailure,
  ProviderSubmitInput,
  ProviderSubmitResult,
  SmsProvider,
} from '../providers/types.ts';
import type { GatewayRepositories, MessageRequest } from '../repositories/types.ts';
import { AppError, clientError, isDuplicateRequestIdError, toAppError } from '../utils/app-error.ts';
import { messageAudit } from '../providers/cn-http.ts';
import { maskMobile, maskSensitive } from '../utils/masking.ts';
import { hashMessageRequest } from '../utils/request-hash.ts';
import type { ProviderHealthGate } from './provider-health-gate.ts';
import type { ProviderSemaphore } from './provider-semaphore.ts';
import type { FixedWindowRateLimiter } from './rate-limiter.ts';
import type { SecurityService } from './security-service.ts';
import type { TemplateService } from './template-service.ts';

interface Dependencies {
  env: AppEnv;
  repositories: GatewayRepositories;
  registry: ProviderRegistry;
  security: SecurityService;
  templates: TemplateService;
  applicationRate: FixedWindowRateLimiter;
  health: ProviderHealthGate;
  semaphore: ProviderSemaphore;
  clock: () => number;
}

function describe(row: MessageRequest) {
  return {
    requestId: row.requestId,
    templateCode: row.templateCode,
    mobileMasked: row.mobileMasked,
    status: row.status,
    providerName: row.providerName,
    providerRequestId: row.providerRequestId,
    acceptedAt: row.acceptedAt?.toISOString() ?? null,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage
      ? String(
          maskSensitive(
            [row.renderedContent, ...Object.values(row.varsJson).map(String)].reduce<string>(
              (msg, value) => (value ? msg.replaceAll(value, '[REDACTED]') : msg),
              row.errorMessage,
            ),
          ),
        )
      : null,
  };
}

function replayResult(row: MessageRequest) {
  const data = describe(row);
  if (row.status === 'accepted') {
    return { code: 'ACCEPTED', data } as const;
  }
  if (row.status === 'received') {
    return { code: 'PENDING', data } as const;
  }
  throw new AppError(409, 'PREVIOUS_FAILURE', 'The previous submission failed', undefined, {
    retryable: false,
    action: 'WAIT_AND_QUERY',
    data,
  });
}

function providerError(failure: ProviderFailure): AppError {
  const unknown = failure.failureClass === 'provider_unknown';
  const transient = failure.failureClass === 'provider_transient';
  return new AppError(unknown ? 502 : 503, failure.code, 'Provider did not confirm submission', undefined, {
    failureClass: failure.failureClass,
    retryable: failure.retryable ?? transient,
    action: failure.action ?? (unknown ? 'WAIT_AND_QUERY' : transient ? 'RETRY_LATER' : 'CHECK_PROVIDER'),
    retryAfterSeconds: failure.retryAfterSeconds,
  });
}

function uncertainProviderFailure(): ProviderFailure {
  return { code: 'PROVIDER_UNKNOWN', failureClass: 'provider_unknown', action: 'WAIT_AND_QUERY' };
}

export class MessageService {
  private readonly deps: Dependencies;

  constructor(deps: Dependencies) {
    this.deps = deps;
  }

  async send(
    raw: unknown,
    sourceIp: string | null,
    authenticated?: (appId: string, protocol: 'standard' | 'legacy_v1') => void,
  ) {
    const { env, registry, security, repositories, templates, applicationRate, health, clock } = this.deps;
    const { request, partner, protocol } = await security.validate(raw, sourceIp);
    authenticated?.(request.appId, protocol);
    const { requestId, appId, templateCode, mobile, vars } = request;
    const hash = hashMessageRequest(request);
    const existing = await repositories.requestRepository.findByRequestId(requestId);
    if (existing) {
      return this.replay(existing, appId, hash);
    }
    const template = await templates.find(templateCode);
    const provider = registry.resolve({
      requested: request.provider,
      template: template.providerName,
      partner: partner.defaultProvider,
      fallback: env.SMS_PROVIDER,
    });
    health.check(provider.name, templateCode);
    applicationRate.consume(appId);

    const now = new Date(clock());
    let row: MessageRequest;
    try {
      row = await repositories.requestRepository.create({
        requestId,
        appId,
        templateCode,
        mobile,
        sourceIp,
        partnerId: partner.id,
        mobileMasked: maskMobile(mobile),
        varsJson: vars,
        renderedContent: null,
        status: 'received',
        providerName: provider.name,
        providerRequestId: null,
        requestHash: hash,
        errorCode: null,
        errorMessage: null,
        acceptedAt: null,
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      if (isDuplicateRequestIdError(error)) {
        const winner = await repositories.requestRepository.findByRequestId(requestId);
        if (winner) {
          return this.replay(winner, appId, hash);
        }
      }
      throw error;
    }

    let result: ProviderSubmitResult;
    let renderedContent: string | undefined;
    try {
      if (
        mobile.startsWith('+') &&
        !/^\+861[3-9]\d{9}$/.test(mobile) &&
        !provider.capabilities.supportsInternational
      ) {
        throw clientError(400, 'INTERNATIONAL_NOT_SUPPORTED', 'Provider does not support international numbers');
      }
      const rendered = templates.render(template, vars);
      renderedContent = rendered.content;
      await repositories.requestRepository.update(requestId, {
        renderedContent: rendered.content,
        updatedAt: new Date(clock()),
      });
      result = await this.submit(provider, { requestId, appId, templateCode, mobile, vars, ...rendered });
    } catch (error) {
      const appError = toAppError(error);
      await repositories.requestRepository.update(requestId, {
        status: 'rejected',
        errorCode: appError.code,
        errorMessage: String(
          maskSensitive(
            [
              ...(renderedContent ? [renderedContent] : []),
              request.mobile,
              ...Object.values(request.vars).map(String),
              request.requestId,
            ].reduce<string>(
              (message, value) => (value ? message.replaceAll(value, '[REDACTED]') : message),
              appError.message,
            ),
          ),
        ),
        updatedAt: new Date(clock()),
      });
      throw appError;
    }

    const error = result.accepted ? undefined : providerError(result.failure);
    const changes = {
      status: result.accepted ? 'accepted' : 'submit_failed',
      providerRequestId: result.providerRequestId,
      acceptedAt: result.accepted ? result.finishedAt : null,
      errorCode: error?.code ?? null,
      errorMessage: error?.message ?? null,
      updatedAt: new Date(clock()),
    } as const;
    await repositories.requestRepository.update(requestId, changes);
    try {
      await this.audit(requestId, provider.name, result);
    } catch (auditError) {
      const errorName =
        auditError instanceof Error && /^[A-Za-z0-9_.-]{1,64}$/.test(auditError.name)
          ? auditError.name
          : 'AuditPersistenceError';
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'message_audit_persistence_failed',
          requestId,
          providerName: provider.name,
          errorName,
        }),
      );
    }
    if (error) {
      throw error;
    }
    return { code: 'ACCEPTED', data: describe({ ...row, ...changes }) } as const;
  }

  private replay(row: MessageRequest, appId: string, hash: string) {
    if (row.appId !== appId || row.requestHash === null || row.requestHash !== hash) {
      throw clientError(409, 'REQUEST_DUPLICATED', 'The request ID is already in use');
    }
    return replayResult(row);
  }

  async getMessage(requestId: string, appId?: string) {
    const { requestRepository, deliveryReportRepository } = this.deps.repositories;
    const row = await requestRepository.findByRequestId(requestId);
    if (!row || (appId !== undefined && row.appId !== appId)) {
      throw clientError(404, 'MESSAGE_NOT_FOUND', 'Message was not found');
    }
    const delivery = await deliveryReportRepository.findLatestByRequestId(requestId);
    return {
      ...describe(row),
      delivery: delivery
        ? {
            deliveryStatus: delivery.deliveryStatus,
            receiveTime: delivery.receiveTime?.toISOString() ?? null,
            smsCount: delivery.smsCount,
          }
        : null,
    };
  }

  private async submit(provider: SmsProvider, input: ProviderSubmitInput): Promise<ProviderSubmitResult> {
    const { health, semaphore, clock } = this.deps;
    const release = semaphore.acquire(provider.name);
    try {
      const complete = health.acquire(provider.name, input.templateCode);
      try {
        const startedAt = new Date(clock());
        let result: ProviderSubmitResult;
        try {
          result = await provider.submit(input);
        } catch (error) {
          const appError = toAppError(error);
          const failureClass = appError.failureClass;
          if (failureClass === 'relay_client' || failureClass === 'relay_transient') {
            throw appError;
          }
          const failure = failureClass
            ? {
                failureClass,
                code: appError.code,
                action: appError.action,
                retryable: appError.retryable,
                retryAfterSeconds: appError.retryAfterSeconds,
              }
            : uncertainProviderFailure();
          result = {
            accepted: false,
            failure,
            providerRequestId: null,
            httpStatus: null,
            providerCode: null,
            providerMessage: null,
            submitPayload: messageAudit(input.mobile, input.requestId, input.content),
            responseBody: null,
            startedAt,
            finishedAt: new Date(clock()),
          };
        }
        // The attempt table only accepts our own allowlisted summary, even for third-party adapters.
        result = { ...result, submitPayload: messageAudit(input.mobile, input.requestId, input.content) };
        complete(result.accepted ? 'success' : result.failure);
        return result;
      } finally {
        complete();
      }
    } finally {
      release();
    }
  }

  private async audit(requestId: string, providerName: string, result: ProviderSubmitResult): Promise<void> {
    const { attemptRepository, providerResponseLogRepository } = this.deps.repositories;
    await attemptRepository.create({
      requestId,
      providerName,
      attemptNo: 1,
      submitPayload: result.submitPayload,
      httpStatus: result.httpStatus,
      providerCode: result.providerCode,
      providerMessage: result.providerMessage,
      providerRequestId: result.providerRequestId,
      resultStatus: result.accepted ? 'accepted' : 'submit_failed',
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
    });
    if (result.httpStatus !== null && result.responseBody !== null) {
      await providerResponseLogRepository.create({
        requestId,
        providerName,
        httpStatus: result.httpStatus,
        responseBody: result.responseBody,
      });
    }
  }
}
