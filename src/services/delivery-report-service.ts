import { randomUUID } from 'node:crypto';
import type { ProviderRegistry } from '../providers/registry.ts';
import type {
  ProviderDeliveryReport,
  ProviderDeliveryReportItem,
  ProviderWebhookInput,
} from '../providers/types.ts';
import type { GatewayRepositories, InboxInput } from '../repositories/types.ts';
import { clientError } from '../utils/app-error.ts';
import { maskMobile } from '../utils/masking.ts';
import { normalizePhone } from '../utils/phone.ts';
import { identifierSchema } from '../utils/validation.ts';

const MAX_PG_INT = 2_147_483_647;

function safeSmsCount(value: number): number {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_PG_INT ? value : 1;
}

function safeInboxSummary(summary: Record<string, unknown>, diffStatus: string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (Object.hasOwn(summary, 'status')) {
    result.status = typeof summary.status === 'string' && summary.status.length <= 32 ? summary.status : null;
  }
  if (Object.hasOwn(summary, 'diffStatus') || diffStatus.length > 0) {
    result.diffStatus = diffStatus.filter((entry) => typeof entry === 'string' && entry.length <= 32);
  }
  if (Object.hasOwn(summary, 'time')) {
    result.time =
      (typeof summary.time === 'string' && summary.time.length <= 64) ||
      (typeof summary.time === 'number' && Number.isFinite(summary.time))
        ? summary.time
        : null;
  }
  if (Object.hasOwn(summary, 'count')) {
    const count =
      typeof summary.count === 'number'
        ? summary.count
        : typeof summary.count === 'string' && /^\d{1,6}$/.test(summary.count)
          ? Number(summary.count)
          : null;
    result.count = count !== null && Number.isSafeInteger(count) && count >= 0 ? count : null;
  }
  return result;
}

export function parsedReport(row: ProviderDeliveryReport): ProviderDeliveryReportItem {
  const deliveryStatus =
    row.deliveryStatus === 'pending' || row.deliveryStatus === 'delivered' || row.deliveryStatus === 'failed'
      ? row.deliveryStatus
      : null;
  return {
    providerRequestId: row.providerRequestId,
    phoneRaw: row.phone,
    deliveryStatus,
    receiveTime: row.receiveTime,
    smsCount: row.smsCount,
    diffStatus: [],
    rawSummary: { deliveryStatus },
    parseStatus: deliveryStatus ? 'parsed' : 'invalid_format',
  };
}
export class DeliveryReportService {
  private readonly repositories: GatewayRepositories;
  private readonly registry: ProviderRegistry;

  constructor(repositories: GatewayRepositories, registry: ProviderRegistry) {
    this.repositories = repositories;
    this.registry = registry;
  }

  async receive(providerName: string, reports: ProviderDeliveryReportItem[]) {
    const batchId = randomUUID();
    const items = reports.map((r): InboxInput => {
      const phoneNormalized = normalizePhone(r.phoneRaw);
      return {
        providerRequestId: r.providerRequestId,
        phoneNormalized,
        phoneMasked: maskMobile(phoneNormalized ? `+${phoneNormalized}` : ''),
        deliveryStatus: r.deliveryStatus,
        receiveTime: r.receiveTime,
        smsCount: safeSmsCount(r.smsCount),
        rawSummary: safeInboxSummary(r.rawSummary, r.diffStatus),
        matchStatus:
          r.parseStatus === 'parsed'
            ? phoneNormalized && r.deliveryStatus
              ? 'pending'
              : 'invalid_format'
            : r.parseStatus,
      };
    });
    const { inboxRepository } = this.repositories;
    await inboxRepository.persistInboxBatch(batchId, providerName, items, new Date());
    const decisions = await inboxRepository.reconcileInboxItems(batchId);
    const upserted = decisions.filter((s) => s === 'matched').length;
    return {
      received: items.length,
      upserted,
      unmatched: items.length - upserted,
    };
  }

  getWebhookProvider(providerName: string) {
    return this.registry.get(identifierSchema.parse(providerName));
  }

  async handleWebhook(providerName: string, input: ProviderWebhookInput) {
    const provider = this.getWebhookProvider(providerName);
    if (!provider.capabilities.supportsDeliveryWebhook || !provider.parseDeliveryWebhook) {
      throw clientError(404, 'WEBHOOK_NOT_SUPPORTED', 'Provider does not support delivery webhooks');
    }
    return this.receive(provider.name, (await provider.parseDeliveryWebhook(input)).map(parsedReport));
  }
}
