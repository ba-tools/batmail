import { describe, expect, it } from "vitest";
import { RefusalThrottle } from "@/platform/session/domain/refusal-throttle";

const MINUTE = 60_000;

describe("which refused attempts are written down", () => {
  it("writes each kind from one address once a window", () => {
    const throttle = new RefusalThrottle(15 * MINUTE, 50);
    expect(throttle.shouldRecord("WRONG_KEY", "192.0.2.1", 0)).toBe(true);
    expect(throttle.shouldRecord("WRONG_KEY", "192.0.2.1", MINUTE)).toBe(false);
    expect(throttle.shouldRecord("RATE_LIMITED", "192.0.2.1", MINUTE)).toBe(true);
    expect(throttle.shouldRecord("WRONG_KEY", "192.0.2.2", MINUTE)).toBe(true);
    expect(throttle.shouldRecord("WRONG_KEY", "192.0.2.1", 15 * MINUTE)).toBe(true);
  });

  it("writes no more than the cap in a window, however many addresses", () => {
    const throttle = new RefusalThrottle(15 * MINUTE, 5);
    const written = Array.from({ length: 20 }, (_, index) => throttle.shouldRecord("CSRF", `198.51.100.${index}`, index));
    expect(written.filter(Boolean)).toHaveLength(5);
    // A new window starts a new count.
    expect(throttle.shouldRecord("CSRF", "198.51.100.99", 15 * MINUTE + 1)).toBe(true);
  });

  it("keeps a bounded memory", () => {
    const throttle = new RefusalThrottle(15 * MINUTE, 1_000_000, 100);
    for (let index = 0; index < 1_000; index += 1) throttle.shouldRecord("WRONG_KEY", `client-${index}`, 0);
    // The oldest address was forgotten, so it can be written again.
    expect(throttle.shouldRecord("WRONG_KEY", "client-0", 1)).toBe(true);
    expect(throttle.shouldRecord("WRONG_KEY", "client-999", 1)).toBe(false);
  });
});
