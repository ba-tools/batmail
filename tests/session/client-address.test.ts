import { describe, expect, it } from "vitest";
import { resolveClientAddress, trustedProxyCount } from "@/platform/session/domain/client-address";

const resolve = (peer: string | null, forwardedFor: string | null, trustedProxies: number) =>
  resolveClientAddress({ peer, forwardedFor, trustedProxies });

describe("the address a sign-in comes from", () => {
  it("is the peer when no proxy is trusted, whatever the client wrote", () => {
    expect(resolve("198.51.100.7", null, 0)).toBe("198.51.100.7");
    expect(resolve("198.51.100.7", "192.0.2.1, 192.0.2.2", 0)).toBe("198.51.100.7");
  });

  it("steps back one address per trusted proxy", () => {
    // Cloudflare's edge wrote the client; the tunnel connector is the peer.
    expect(resolve("172.18.0.5", "192.0.2.10", 1)).toBe("192.0.2.10");
    // A forged entry left of the real one is never believed.
    expect(resolve("172.18.0.5", "192.0.2.99, 192.0.2.10", 1)).toBe("192.0.2.10");
    expect(resolve("127.0.0.1", "192.0.2.10, 198.51.100.20", 2)).toBe("192.0.2.10");
  });

  it("keeps the nearest address when a request skipped a proxy", () => {
    expect(resolve("198.51.100.7", null, 1)).toBe("198.51.100.7");
    expect(resolve("198.51.100.7", "192.0.2.1", 3)).toBe("198.51.100.7");
  });

  it("falls back to the forwarded chain without the web server's header, and to one bucket with nothing", () => {
    expect(resolve(null, "192.0.2.1, 127.0.0.1", 0)).toBe("127.0.0.1");
    expect(resolve(null, "192.0.2.1, 127.0.0.1", 1)).toBe("192.0.2.1");
    expect(resolve(null, null, 0)).toBe("direct");
  });

  it("reads TRUSTED_PROXIES as a small number, anything else as none", () => {
    expect(trustedProxyCount(undefined)).toBe(0);
    expect(trustedProxyCount("")).toBe(0);
    expect(trustedProxyCount("1")).toBe(1);
    expect(trustedProxyCount(" 2 ")).toBe(2);
    expect(trustedProxyCount("true")).toBe(0);
    expect(trustedProxyCount("-1")).toBe(0);
    expect(trustedProxyCount("99")).toBe(10);
  });
});
