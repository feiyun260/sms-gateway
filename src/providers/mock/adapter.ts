import { messageAudit } from '../cn-http.ts';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { identifierSchema, mobileSchema } from '../../utils/validation.ts';
import type {
  ProviderDeliveryReport, ProviderFailure, ProviderSubmitInput, ProviderSubmitResult, ProviderWebhookInput, SmsProvider,
} from '../types.ts';

const failures = {
  timeout: { httpStatus: null, code: 'PROVIDER_TIMEOUT', failureClass: 'provider_unknown', action: 'WAIT_AND_QUERY' },
  unavailable: { httpStatus: 503, code: 'PROVIDER_UNAVAILABLE', failureClass: 'provider_transient', action: 'RETRY_LATER' },
  rate_limited: {
    httpStatus: 429,
    code: 'PROVIDER_RATE_LIMITED',
    failureClass: 'provider_transient',
    action: 'RETRY_LATER',
    retryAfterSeconds: 1,
  },
  balance: { httpStatus: 402, code: 'PROVIDER_BALANCE_EXHAUSTED', failureClass: 'provider_permanent', action: 'CHECK_PROVIDER' },
  template: {
    httpStatus: 403,
    code: 'PROVIDER_TEMPLATE_BLOCKED',
    failureClass: 'provider_permanent',
    action: 'CHECK_PROVIDER',
    scope: 'template',
  },
} as const satisfies Record<string, ProviderFailure & { httpStatus: number | null }>;

type MockOutcome = 'success' | keyof typeof failures;

interface MockOptions {
  outcome?: MockOutcome | ((input: ProviderSubmitInput) => MockOutcome);
  clock?: () => number;
}

export const mockDeliverySchema = z.array(z.object({
  providerRequestId: identifierSchema,
  phone: mobileSchema,
  deliveryStatus: z.enum(['delivered', 'failed', 'pending']),
  receiveTime: z.iso.datetime({ offset: true }).nullable().optional(),
  smsCount: z.number().int().positive().optional(),
  diffStatus: z.array(z.unknown()).optional(),
})).max(1000);

export class MockSmsProvider implements SmsProvider {
  readonly name = 'mock';
  readonly displayName = 'Mock';
  readonly capabilities = {
    supportsDeliveryWebhook: true,
    supportsDeliveryPull: true,
    supportsInternational: true,
  };

  private readonly options: MockOptions;
  private readonly queue: ProviderDeliveryReport[] = [];

  constructor(options: MockOptions = {}) {
    this.options = options;
  }

  async submit(input: ProviderSubmitInput): Promise<ProviderSubmitResult> {
    const clock = this.options.clock ?? Date.now;
    const startedAt = new Date(clock());
    const configured = this.options.outcome;
    const outcome = typeof configured === 'function' ? configured(input) : configured ?? 'success';
    const audit = { startedAt, finishedAt: new Date(clock()), submitPayload: messageAudit(input.mobile, input.requestId, input.content) };
    if (outcome !== 'success') {
      const { httpStatus, ...failure } = failures[outcome];
      return {
        ...audit,
        accepted: false,
        providerRequestId: null,
        httpStatus,
        providerCode: failure.code,
        providerMessage: `Simulated ${outcome}`,
        responseBody: httpStatus === null ? null : JSON.stringify({ code: failure.code }),
        failure: { ...failure, retryable: failure.failureClass === 'provider_transient' },
      };
    }

    const providerRequestId = `mock-${randomUUID()}`;
    this.queue.push({
      providerRequestId,
      phone: input.mobile,
      deliveryStatus: 'delivered',
      receiveTime: audit.finishedAt,
      smsCount: 1,
      diffStatus: [],
      rawPayload: { simulated: true },
    });
    if (this.queue.length > 1000) {
      this.queue.shift();
    }
    return {
      ...audit,
      accepted: true,
      providerRequestId,
      httpStatus: 200,
      providerCode: 'OK',
      providerMessage: 'Accepted by mock provider',
      responseBody: JSON.stringify({ providerRequestId }),
    };
  }

  async parseDeliveryWebhook({ body }: ProviderWebhookInput): Promise<ProviderDeliveryReport[]> {
    return mockDeliverySchema.parse(body).map((report) => ({
      providerRequestId: report.providerRequestId,
      phone: report.phone,
      deliveryStatus: report.deliveryStatus,
      receiveTime: report.receiveTime ? new Date(report.receiveTime) : null,
      smsCount: report.smsCount ?? 1,
      diffStatus: report.diffStatus ?? [],
      rawPayload: report,
    }));
  }

  async pullDeliveryReports({ limit = 100 } = {}): Promise<ProviderDeliveryReport[]> {
    return this.queue.splice(0, limit);
  }
}
