export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterMs: number };

/**
 * Failed sign-ins per client address, in this process: after `maxFailures`
 * wrong keys within `windowMs`, the address waits until the oldest failure
 * leaves the window. A success clears the address.
 */
export class SignInRateLimiter {
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly maxFailures = 10,
    private readonly windowMs = 15 * 60 * 1000,
    private readonly maxTracked = 10_000,
  ) {}

  check(client: string, now: number): RateLimitDecision {
    const recent = this.recent(client, now);
    if (recent.length < this.maxFailures) return { allowed: true };
    return { allowed: false, retryAfterMs: Math.max(1, recent[0]! + this.windowMs - now) };
  }

  recordFailure(client: string, now: number) {
    const recent = this.recent(client, now);
    recent.push(now);
    this.failures.set(client, recent);
    if (this.failures.size > this.maxTracked) {
      // Forget the oldest entry so memory stays bounded.
      const oldest = this.failures.keys().next().value;
      if (oldest !== undefined) this.failures.delete(oldest);
    }
  }

  reset(client: string) {
    this.failures.delete(client);
  }

  private recent(client: string, now: number): number[] {
    const kept = (this.failures.get(client) ?? []).filter((at) => now - at < this.windowMs);
    if (kept.length === 0) this.failures.delete(client);
    return kept;
  }
}
