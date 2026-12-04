import type { providerNames } from '../config/env.ts';
import type { DeliveryReport } from '../repositories/types.ts';
import type { ErrorRisk } from '../utils/app-error.ts';

export type ProviderName = (typeof providerNames)[number];

export interface ProviderSubmitInput {
  requestId: string;
  appId: string;
  templateCode: string;
  mobile: string;
  vars: Record<string, string | number | boolean>;
  content: string;
  signName: string | null;
  providerTemplateId: string | null;
}

export interface ProviderFailure extends ErrorRisk {
  failureClass: 'provider_permanent' | 'provider_transient' | 'provider_unknown';
  code: string;
  scope?: 'provider' | 'template';
}

export type ProviderSubmitResult = {
  providerRequestId: string | null;
  httpStatus: number | null;
  providerCode: string | null;
  providerMessage: string | null;
  submitPayload: Record<string, unknown>;
  responseBody: string | null;
  startedAt: Date;
  finishedAt: Date;
} & ({ accepted: true; providerRequestId: string } | { accepted: false; failure: ProviderFailure });

export type ProviderDeliveryReport = Omit<DeliveryReport,
  'id' | 'createdAt' | 'updatedAt' | 'requestId' | 'providerName'>;

export interface ProviderWebhookInput {
  headers: Record<string, string>;
  body: unknown;
  rawBody: string;
}

export interface SmsProvider {
  readonly name: ProviderName;
  readonly displayName: string;
  readonly capabilities: {
    supportsDeliveryWebhook: boolean;
    supportsDeliveryPull: boolean;
    supportsInternational: boolean;
  };
  submit(input: ProviderSubmitInput): Promise<ProviderSubmitResult>;
  parseDeliveryWebhook?(input: ProviderWebhookInput): Promise<ProviderDeliveryReport[]>;
  pullDeliveryReports?(input?: { limit?: number }): Promise<ProviderDeliveryReport[]>;
}
