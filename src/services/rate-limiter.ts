import { AppError } from '../utils/app-error.ts';

interface Bucket {
  count: number;
  expiresAt: number;
}

export class FixedWindowRateLimiter {
  private readonly max: number;
  private readonly windowMs: number;
  private readonly clock: () => number;
  private readonly buckets = new Map<string, Bucket>();
  private nextSweep = 0;

  constructor(max: number, windowMs: number, clock = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.clock = clock;
  }

  consume(key: string): void {
    const now = this.clock();
    if (now >= this.nextSweep) {
      for (const [bucketKey, bucket] of this.buckets) {
        if (now >= bucket.expiresAt) {
          this.buckets.delete(bucketKey);
        }
      }
      this.nextSweep = now + this.windowMs;
    }

    let bucket = this.buckets.get(key);
    if (!bucket || now >= bucket.expiresAt) {
      bucket = { count: 0, expiresAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    if (bucket.count >= this.max) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many requests', undefined, {
        retryable: true,
        failureClass: 'relay_transient',
        action: 'RETRY_LATER',
        retryAfterSeconds: Math.ceil((bucket.expiresAt - now) / 1000),
      });
    }
    bucket.count++;
  }
}
