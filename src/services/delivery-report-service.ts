import { z } from 'zod';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { ProviderDeliveryReport, ProviderWebhookInput } from '../providers/types.ts';
import type { GatewayRepositories } from '../repositories/types.ts';
import { clientError } from '../utils/app-error.ts';
import { identifierSchema } from '../utils/validation.ts';

const limitSchema = z.number().int().min(1).max(1000).optional();

export class DeliveryReportService {
  private readonly repositories: GatewayRepositories;
  private readonly registry: ProviderRegistry;

  constructor(repositories: GatewayRepositories, registry: ProviderRegistry) {
    this.repositories = repositories;
    this.registry = registry;
  }

  async receive(providerName: string, reports: ProviderDeliveryReport[]) {
    let upserted = 0;
    for (const report of reports) {
      const request = await this.repositories.requestRepository.findByProviderRequestId(report.providerRequestId, providerName);
      if (!request || request.mobile !== report.phone) {
        continue;
      }
      await this.repositories.deliveryReportRepository.upsert({ ...report, providerName, requestId: request.requestId });
      upserted++;
    }
    return { received: reports.length, upserted, unmatched: reports.length - upserted };
  }

  async handleWebhook(providerName: string, input: ProviderWebhookInput) {
    const provider = this.registry.get(identifierSchema.parse(providerName));
    if (!provider.capabilities.supportsDeliveryWebhook || !provider.parseDeliveryWebhook) {
      throw clientError(404, 'WEBHOOK_NOT_SUPPORTED', 'Provider does not support delivery webhooks');
    }
    return this.receive(provider.name, await provider.parseDeliveryWebhook(input));
  }

  async pullFromProvider(providerName: string, limit?: number) {
    const provider = this.registry.get(identifierSchema.parse(providerName));
    if (!provider.capabilities.supportsDeliveryPull || !provider.pullDeliveryReports) {
      throw clientError(404, 'DELIVERY_PULL_NOT_SUPPORTED', 'Provider does not support delivery pulls');
    }
    return this.receive(provider.name, await provider.pullDeliveryReports({ limit: limitSchema.parse(limit) }));
  }
}
