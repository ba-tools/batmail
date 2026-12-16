/**
 * Which refused attempts reach the audit log. A guessing run or a page that
 * keeps posting from another site would otherwise write one row per request,
 * so each kind of refusal from one client address is written at most once a
 * window, and no more than `maxPerWindow` refusals of any kind are written
 * in a window however many addresses they come from. The address is only a
 * key in this process's memory; it is never written anywhere.
 */
export class RefusalThrottle {
  private readonly lastWritten = new Map<string, number>();
  private windowStartedAt = Number.NEGATIVE_INFINITY;
  private writtenInWindow = 0;

  constructor(
    private readonly windowMs = 15 * 60 * 1000,
    private readonly maxPerWindow = 50,
    private readonly maxTracked = 10_000,
  ) {}

  /** True when this refusal should be written; counts it if so. */
  shouldRecord(kind: string, client: string, now: number): boolean {
    if (now - this.windowStartedAt >= this.windowMs) {
      this.windowStartedAt = now;
      this.writtenInWindow = 0;
    }
    const key = `${kind}\u0000${client}`;
    const last = this.lastWritten.get(key);
    if (last !== undefined && now - last < this.windowMs) return false;
    if (this.writtenInWindow >= this.maxPerWindow) return false;
    this.writtenInWindow += 1;
    this.lastWritten.delete(key);
    this.lastWritten.set(key, now);
    if (this.lastWritten.size > this.maxTracked) {
      // Forget the oldest entry so memory stays bounded.
      const oldest = this.lastWritten.keys().next().value;
      if (oldest !== undefined) this.lastWritten.delete(oldest);
    }
    return true;
  }
}
