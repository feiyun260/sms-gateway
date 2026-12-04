import { z } from 'zod';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { PullStateRepository } from '../repositories/types.ts';
import { clientError } from '../utils/app-error.ts';
import { DeliveryReportService, parsedReport } from './delivery-report-service.ts';

export const pullLimit = z.number().int().min(1).max(2000).default(500);
export const pullControl = z.strictObject({
  enabled: z.boolean(),
  minIntervalMs: z.number().int().min(30000).max(2147483647).optional(),
});
export const pullOptions = z.strictObject({ limit: pullLimit });
type Result = { received: number; upserted: number; unmatched: number };
export class DeliveryPullCoordinator {
  private readonly registry: ProviderRegistry;
  private readonly service: DeliveryReportService;
  private readonly states: PullStateRepository;
  private readonly interval: number;
  private readonly clock: () => number;
  private readonly active = new Map<string, Promise<Result>>();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  constructor(
    registry: ProviderRegistry,
    service: DeliveryReportService,
    states: PullStateRepository,
    interval: number,
    clock = Date.now,
  ) {
    this.registry = registry;
    this.service = service;
    this.states = states;
    this.interval = interval;
    this.clock = clock;
  }
  private provider(name: string) {
    const p = this.registry.get(name);
    if (!p.capabilities.supportsDeliveryPull || !(p.pullDeliveryReports || p.pullRawDeliveryReports))
      throw clientError(404, 'DELIVERY_PULL_NOT_SUPPORTED', 'Provider does not support delivery pulls');
    return p;
  }
  async control(name: string, input: z.input<typeof pullControl>) {
    this.provider(name);
    const { enabled, minIntervalMs } = pullControl.parse(input);
    return this.states.control(name, enabled, minIntervalMs, new Date(this.clock()), this.interval);
  }
  async pull(name: string, limit?: number) {
    const provider = this.provider(name),
      size = pullLimit.parse(limit);
    if (this.stopped) throw clientError(503, 'PULL_DRAINING', 'Delivery pull scheduler is stopping');
    if (this.active.has(name)) throw clientError(409, 'PULL_IN_PROGRESS', 'Delivery pull in progress');
    const job = (async () => {
      const result = await this.states.reserve(name, new Date(this.clock()));
      if (result === 'disabled') throw clientError(409, 'PULL_CONSUMER_DISABLED', 'Delivery consumer is disabled');
      if (result === 'cooldown') throw clientError(429, 'PULL_COOLDOWN_ACTIVE', 'Delivery pull cooldown is active');
      const reports = provider.pullRawDeliveryReports
        ? await provider.pullRawDeliveryReports({ limit: size })
        : (await provider.pullDeliveryReports!({ limit: size })).map(parsedReport);
      return this.service.receive(name, reports);
    })();
    this.active.set(name, job);
    try {
      return await job;
    } finally {
      this.active.delete(name);
    }
  }
  async snapshot() {
    const states = await this.states.list();
    return this.registry.list().map(
      (p) =>
        states.find((s) => s.providerName === p.name) ?? {
          providerName: p.name,
          enabled: false,
          minIntervalMs: this.interval,
          lastPulledAt: null,
          updatedAt: null,
        },
    );
  }
  start() {
    if (this.timer || this.stopped) return;
    // The persistent per-channel interval is authoritative, including after online changes.
    this.timer = setInterval(
      () => {
        for (const p of this.registry.list())
          if (p.capabilities.supportsDeliveryPull && !this.active.has(p.name)) {
            void this.pull(p.name).catch((error) => {
              if (!['PULL_CONSUMER_DISABLED', 'PULL_COOLDOWN_ACTIVE'].includes(error?.code))
                console.error(
                  JSON.stringify({
                    event: 'delivery_pull_failed',
                    providerName: p.name,
                  }),
                );
            });
          }
      },
      30000,
    );
    this.timer.unref();
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }
  async waitForIdle(timeoutMs?: number) {
    if (!this.active.size) return true;
    const settled = Promise.allSettled([...this.active.values()]).then(() => true);
    if (timeoutMs === undefined) return settled;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        settled,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
