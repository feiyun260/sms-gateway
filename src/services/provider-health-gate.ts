import { AppError } from '../utils/app-error.ts';
import type { ErrorRisk } from '../utils/app-error.ts';

const maxCooldownMs = 60 * 60 * 1000;

type Outcome = 'success' | {
  failureClass?: ErrorRisk['failureClass'];
  scope?: 'provider' | 'template';
};

interface Circuit {
  failures: number[];
  openUntil: number | null;
  openCount: number;
  halfOpenProbeInFlight: boolean;
  generation: number;
}

interface Channel {
  paused: boolean;
  global: Circuit;
  templates: Map<string, Circuit>;
}

function newCircuit(): Circuit {
  return { failures: [], openUntil: null, openCount: 0, halfOpenProbeInFlight: false, generation: 0 };
}

export class ProviderHealthGate {
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly windowMs: number;
  private readonly clock: () => number;
  private readonly channels = new Map<string, Channel>();

  constructor(threshold: number, cooldownMs: number, clock = Date.now, windowMs = cooldownMs) {
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
    this.clock = clock;
    this.windowMs = windowMs;
  }

  initialize(providerName: string): void {
    this.channel(providerName);
  }

  setPaused(providerName: string, paused: boolean): void {
    this.channel(providerName).paused = paused;
  }

  check(providerName: string, templateCode: string): void {
    const channel = this.channel(providerName);
    if (channel.paused) {
      throw this.blocked('PROVIDER_PAUSED');
    }
    const now = this.clock();
    for (const circuit of [channel.global, channel.templates.get(templateCode)]) {
      if (circuit?.openUntil != null && (now < circuit.openUntil || circuit.halfOpenProbeInFlight)) {
        throw this.blocked('PROVIDER_CIRCUIT_OPEN', Math.max(1, Math.ceil((circuit.openUntil - now) / 1000)));
      }
    }
  }

  acquire(providerName: string, templateCode: string): (outcome?: Outcome) => void {
    this.check(providerName, templateCode);
    const channel = this.channel(providerName);
    const initialTemplate = channel.templates.get(templateCode);
    const lease = [channel.global, initialTemplate].filter((circuit) => circuit !== undefined).map((circuit) => {
      const probe = circuit.openUntil !== null;
      if (probe) {
        circuit.halfOpenProbeInFlight = true;
      }
      return { circuit, probe, generation: circuit.generation };
    });
    let released = false;
    return (outcome) => {
      if (released) {
        return;
      }
      released = true;
      for (const { circuit, probe } of lease) {
        if (probe) {
          circuit.halfOpenProbeInFlight = false;
        }
      }
      if (outcome === 'success') {
        for (const { circuit, probe, generation } of lease) {
          if (probe && generation === circuit.generation) {
            Object.assign(circuit, newCircuit(), { generation: generation + 1 });
          }
        }
        if (initialTemplate !== undefined
          && channel.templates.get(templateCode) === initialTemplate
          && initialTemplate.openUntil === null
          && initialTemplate.failures.length === 0) {
          channel.templates.delete(templateCode);
        }
        return;
      }
      const failure = outcome?.failureClass;
      if (failure !== 'provider_permanent' && failure !== 'provider_transient' && failure !== 'provider_unknown') {
        return;
      }
      let circuit = channel.global;
      if (outcome?.scope === 'template') {
        circuit = channel.templates.get(templateCode) ?? newCircuit();
        channel.templates.set(templateCode, circuit);
      }
      const admission = lease.find((entry) => entry.circuit === circuit);
      if ((admission && admission.generation !== circuit.generation) || (circuit.openUntil !== null && !admission?.probe)) {
        return;
      }
      const now = this.clock();
      circuit.failures = circuit.failures.filter((time) => now - time < this.windowMs);
      circuit.failures.push(now);
      if (admission?.probe || failure === 'provider_permanent' || circuit.failures.length >= this.threshold) {
        const delay = Math.min(maxCooldownMs, this.cooldownMs * 2 ** circuit.openCount);
        circuit.openUntil = now + delay;
        circuit.openCount++;
        circuit.generation++;
        circuit.failures = [];
      }
    };
  }

  snapshot() {
    const now = this.clock();
    const describe = (circuit: Circuit) => ({
      state: circuit.openUntil === null ? 'closed' : now < circuit.openUntil ? 'open' : 'half_open',
      openUntil: circuit.openUntil,
      halfOpenProbeInFlight: circuit.halfOpenProbeInFlight,
      failures: circuit.failures.filter((time) => now - time < this.windowMs).length,
    });
    return Object.fromEntries([...this.channels].map(([name, channel]) => [name, {
      paused: channel.paused,
      global: describe(channel.global),
      templates: Object.fromEntries([...channel.templates].map(([key, circuit]) => [key, describe(circuit)])),
    }]));
  }

  private channel(name: string): Channel {
    let channel = this.channels.get(name);
    if (!channel) {
      channel = { paused: false, global: newCircuit(), templates: new Map() };
      this.channels.set(name, channel);
    }
    return channel;
  }

  private blocked(code: string, retryAfterSeconds?: number): AppError {
    return new AppError(503, code, 'Provider submissions are temporarily blocked', undefined, {
      retryable: true,
      failureClass: 'relay_transient',
      action: 'PAUSE_AND_POLL',
      retryAfterSeconds,
    });
  }
}
