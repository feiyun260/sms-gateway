import { AppError } from '../utils/app-error.ts';

export class ProviderSemaphore {
  private readonly max: number;
  private readonly active = new Map<string, number>();

  constructor(max: number) {
    this.max = max;
  }

  acquire(providerName: string): () => void {
    const active = this.active.get(providerName) ?? 0;
    if (active >= this.max) {
      throw new AppError(503, 'PROVIDER_CONCURRENCY_EXCEEDED', 'Provider concurrency limit reached', undefined, {
        retryable: true,
        failureClass: 'relay_transient',
        action: 'RETRY_LATER',
      });
    }
    this.active.set(providerName, active + 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const remaining = (this.active.get(providerName) ?? 1) - 1;
      if (remaining > 0) {
        this.active.set(providerName, remaining);
      } else {
        this.active.delete(providerName);
      }
    };
  }
}
