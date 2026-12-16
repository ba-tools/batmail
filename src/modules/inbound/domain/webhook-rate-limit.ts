export type WebhookRateDecision =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

type BucketSize = {
  /** Requests a quiet bucket lets through at once. */
  capacity: number;
  /** Requests per second the bucket earns back. */
  refillPerSecond: number;
};

export type WebhookRateLimits = {
  /** One sending address (the provider's servers, or whoever pretends to be). */
  perSource: BucketSize;
  /** One domain's webhook, whoever calls it. */
  perDomain: BucketSize;
  /**
   * What a refused request (bad signature, unknown domain, oversized,
   * malformed) costs its source on top of the request itself, so a flood of
   * forged calls slows down long before signed traffic would.
   */
  refusedCost: number;
  /** Buckets kept in memory at most; the oldest are forgotten first. */
  maxTracked: number;
};

export const DEFAULT_WEBHOOK_RATE_LIMITS: WebhookRateLimits = {
  perSource: { capacity: 300, refillPerSecond: 5 },
  perDomain: { capacity: 1_000, refillPerSecond: 20 },
  refusedCost: 20,
  maxTracked: 10_000,
};

type Bucket = { tokens: number; updatedAt: number };

/**
 * Token buckets for the public webhook routes, per source and per domain, in
 * this process. Providers retry a refused delivery, so a limit only delays
 * mail; it never loses it, and catch-up reads anything a provider gave up on.
 * The limit is checked before any database or signature work and never
 * replaces either: a request it lets through is verified as before.
 */
export class WebhookRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly limits: WebhookRateLimits = DEFAULT_WEBHOOK_RATE_LIMITS) {}

  /** Takes one request from the source's and the domain's buckets. */
  take(input: { source: string; domain: string; now: number }): WebhookRateDecision {
    const source = this.refill(`source:${input.source}`, this.limits.perSource, input.now);
    const domain = this.refill(`domain:${input.domain}`, this.limits.perDomain, input.now);
    if (source.tokens < 1 || domain.tokens < 1) {
      const wait = Math.max(
        source.tokens < 1 ? (1 - source.tokens) / this.limits.perSource.refillPerSecond : 0,
        domain.tokens < 1 ? (1 - domain.tokens) / this.limits.perDomain.refillPerSecond : 0,
      );
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(wait)) };
    }
    source.tokens -= 1;
    domain.tokens -= 1;
    return { allowed: true };
  }

  /** Charges a source for a request the webhook refused. */
  refused(input: { source: string; now: number }) {
    const source = this.refill(`source:${input.source}`, this.limits.perSource, input.now);
    // A bucket may go below zero: the source then waits longer.
    source.tokens = Math.max(-this.limits.perSource.capacity, source.tokens - this.limits.refusedCost);
  }

  private refill(key: string, size: BucketSize, now: number): Bucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: size.capacity, updatedAt: now };
      if (this.buckets.size >= this.limits.maxTracked) this.forgetOldest();
    } else {
      // Map order is insertion order: re-inserting keeps busy buckets last.
      this.buckets.delete(key);
      const earned = (Math.max(0, now - bucket.updatedAt) / 1000) * size.refillPerSecond;
      bucket.tokens = Math.min(size.capacity, bucket.tokens + earned);
      bucket.updatedAt = now;
    }
    this.buckets.set(key, bucket);
    return bucket;
  }

  private forgetOldest() {
    const oldest = this.buckets.keys().next().value;
    if (oldest !== undefined) this.buckets.delete(oldest);
  }
}
