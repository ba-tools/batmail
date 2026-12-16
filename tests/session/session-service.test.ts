import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accessKeyFingerprint,
  CSRF_COOKIE,
  CSRF_HEADER,
  guardRequest,
  SESSION_LIFETIME_MS,
  SESSION_TOUCH_INTERVAL_MS,
  SessionService,
  SignInRateLimiter,
  type SessionRecord,
  type SessionStore,
} from "@/platform/session";

const KEY = "an-example-access-key-of-enough-length";
const OTHER_KEY = "another-example-access-key-of-length";

/** Keeps sessions in memory, the way the Prisma store keeps them in Postgres. */
class MemoryStore implements SessionStore {
  rows = new Map<string, SessionRecord & { tokenHash: string }>();
  private next = 0;

  async create(input: { tokenHash: string; accessKeyFingerprint: string; deviceLabel: string; now: Date; expiresAt: Date }) {
    const row = {
      id: `s${++this.next}`,
      tokenHash: input.tokenHash,
      accessKeyFingerprint: input.accessKeyFingerprint,
      deviceLabel: input.deviceLabel,
      createdAt: input.now,
      lastSeenAt: input.now,
      expiresAt: input.expiresAt,
      revokedAt: null,
    };
    this.rows.set(row.id, row);
    return row;
  }
  async findByTokenHash(tokenHash: string) {
    return [...this.rows.values()].find((row) => row.tokenHash === tokenHash) ?? null;
  }
  async touch(id: string, lastSeenAt: Date, expiresAt: Date) {
    Object.assign(this.rows.get(id)!, { lastSeenAt, expiresAt });
  }
  async revoke(id: string, now: Date) {
    this.rows.get(id)!.revokedAt ??= now;
  }
  async revokeAllExcept(id: string, now: Date) {
    let count = 0;
    for (const row of this.rows.values()) {
      if (row.id !== id && !row.revokedAt) {
        row.revokedAt = now;
        count += 1;
      }
    }
    return count;
  }
  async revokeOtherKeys(fingerprint: string, now: Date) {
    let count = 0;
    for (const row of this.rows.values()) {
      if (row.accessKeyFingerprint !== fingerprint && !row.revokedAt) {
        row.revokedAt = now;
        count += 1;
      }
    }
    return count;
  }
  async listActive(now: Date) {
    return [...this.rows.values()].filter((row) => !row.revokedAt && row.expiresAt > now);
  }
}

function setup() {
  let accessKey = KEY;
  let now = new Date("2026-12-10T10:00:00Z");
  const store = new MemoryStore();
  const service = new SessionService({
    store,
    accessKey: () => accessKey,
    limiter: new SignInRateLimiter(3, 60_000),
    now: () => now,
  });
  return {
    store,
    service,
    setKey: (key: string) => (accessKey = key),
    advance: (ms: number) => (now = new Date(now.getTime() + ms)),
    signIn: (key = KEY, client = "198.51.100.7") => service.signIn({ accessKey: key, client, deviceLabel: "Firefox on Linux" }),
  };
}

describe("signing in with the access key", () => {
  it("refuses a wrong key and stores nothing", async () => {
    const { signIn, store } = setup();
    expect(await signIn("not-the-key-but-long-enough-anyway")).toEqual({ ok: false, reason: "wrong-key" });
    expect(await signIn("")).toEqual({ ok: false, reason: "wrong-key" });
    expect(store.rows.size).toBe(0);
  });

  it("stores only the token's hash and the key's fingerprint", async () => {
    const { signIn, store } = setup();
    const result = await signIn();
    if (!result.ok) throw new Error("sign-in failed");
    const [row] = store.rows.values();
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.tokenHash).not.toContain(result.token);
    expect(row.accessKeyFingerprint).toBe(accessKeyFingerprint(KEY));
    expect(row.accessKeyFingerprint).not.toContain(KEY);
    expect(result.csrfToken).not.toBe(result.token);
  });

  it("slows down one address after repeated wrong keys, even with the right key", async () => {
    const { signIn, advance } = setup();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await signIn(OTHER_KEY)).toMatchObject({ reason: "wrong-key" });
    }
    expect(await signIn(KEY)).toMatchObject({ ok: false, reason: "rate-limited" });
    // Another address is not affected.
    expect(await signIn(KEY, "198.51.100.8")).toMatchObject({ ok: true });
    advance(60_001);
    expect(await signIn(KEY)).toMatchObject({ ok: true });
  });

  it("a success clears the address's failures", async () => {
    const { signIn } = setup();
    await signIn(OTHER_KEY);
    await signIn(OTHER_KEY);
    expect(await signIn(KEY)).toMatchObject({ ok: true });
    await signIn(OTHER_KEY);
    await signIn(OTHER_KEY);
    expect(await signIn(KEY)).toMatchObject({ ok: true });
  });
});

describe("sessions", () => {
  it("lasts 30 days from its last use, sliding forward", async () => {
    const { signIn, service, advance } = setup();
    const result = await signIn();
    if (!result.ok) throw new Error("sign-in failed");
    advance(SESSION_LIFETIME_MS - 1000);
    const used = await service.resolve(result.token);
    expect(used).not.toBeNull();
    advance(SESSION_LIFETIME_MS - 1000);
    expect(await service.resolve(result.token)).not.toBeNull();
    advance(SESSION_LIFETIME_MS + 1);
    expect(await service.resolve(result.token)).toBeNull();
  });

  it("writes last-seen at most every few minutes", async () => {
    const { signIn, service, store, advance } = setup();
    const result = await signIn();
    if (!result.ok) throw new Error("sign-in failed");
    const touch = vi.spyOn(store, "touch");
    advance(1000);
    await service.resolve(result.token);
    expect(touch).not.toHaveBeenCalled();
    advance(SESSION_TOUCH_INTERVAL_MS);
    await service.resolve(result.token);
    expect(touch).toHaveBeenCalledTimes(1);
  });

  it("a changed key ends every session made with the old one", async () => {
    const { signIn, service, store, setKey } = setup();
    const first = await signIn();
    const second = await signIn();
    if (!first.ok || !second.ok) throw new Error("sign-in failed");
    setKey(OTHER_KEY);
    expect(await service.resolve(first.token)).toBeNull();
    expect(store.rows.get(first.session.id)!.revokedAt).not.toBeNull();
    // At startup, the rest are ended without waiting for a request.
    expect(await service.endSessionsOfOldKeys()).toBe(1);
    expect(store.rows.get(second.session.id)!.revokedAt).not.toBeNull();
    // Going back to the old key brings nothing back.
    setKey(KEY);
    expect(await service.resolve(second.token)).toBeNull();
  });

  it("signs out this browser, or every other one", async () => {
    const { signIn, service } = setup();
    const results = await Promise.all([signIn(), signIn(), signIn()]);
    const [a, b, c] = results.map((result) => {
      if (!result.ok) throw new Error("sign-in failed");
      return result;
    });
    await service.signOut(a.token);
    expect(await service.resolve(a.token)).toBeNull();
    expect(await service.signOutOthers(b.session.id)).toBe(1);
    expect(await service.resolve(b.token)).not.toBeNull();
    expect(await service.resolve(c.token)).toBeNull();
    expect((await service.listSessions()).map((session) => session.id)).toEqual([b.session.id]);
  });

  it("signs out one other browser by its session", async () => {
    const { signIn, service } = setup();
    const results = await Promise.all([signIn(), signIn()]);
    const [mine, other] = results.map((result) => {
      if (!result.ok) throw new Error("sign-in failed");
      return result;
    });
    expect(await service.signOutSession(other.session.id)).toBe(true);
    expect(await service.resolve(other.token)).toBeNull();
    expect(await service.resolve(mine.token)).not.toBeNull();
    // Already ended, or never there: nothing to do.
    expect(await service.signOutSession(other.session.id)).toBe(false);
    expect(await service.signOutSession("00000000-0000-4000-8000-000000000000")).toBe(false);
  });

  it("ignores a malformed or unknown cookie", async () => {
    const { service } = setup();
    for (const token of [undefined, null, "", "short", "x".repeat(43)]) {
      expect(await service.resolve(token)).toBeNull();
    }
  });
});

describe("cross-site requests", () => {
  const base = {
    method: "POST",
    pathname: "/api/drafts",
    allowedOrigins: ["https://mail.example.com"],
    csrfCookie: "csrf-token-value",
    csrfHeader: "csrf-token-value",
  };

  it("lets reads through and a same-origin write with its token", () => {
    expect(guardRequest({ ...base, method: "GET", origin: "https://evil.example.net", secFetchSite: "cross-site", csrfHeader: null })).toEqual({ allowed: true });
    expect(guardRequest({ ...base, origin: "https://mail.example.com", secFetchSite: "same-origin" })).toEqual({ allowed: true });
    expect(guardRequest({ ...base, origin: null, secFetchSite: "same-origin" })).toEqual({ allowed: true });
  });

  it("refuses a write from another site", () => {
    expect(guardRequest({ ...base, origin: "https://evil.example.net", secFetchSite: null })).toEqual({ allowed: false, reason: "cross-site" });
    expect(guardRequest({ ...base, origin: "https://mail.example.com", secFetchSite: "cross-site" })).toEqual({ allowed: false, reason: "cross-site" });
    expect(guardRequest({ ...base, origin: "https://mail.example.com", secFetchSite: "same-site" })).toEqual({ allowed: false, reason: "cross-site" });
    expect(guardRequest({ ...base, origin: null, secFetchSite: null })).toEqual({ allowed: false, reason: "cross-site" });
  });

  it("refuses a write without the CSRF token echoed in the header", () => {
    const same = { ...base, origin: "https://mail.example.com", secFetchSite: "same-origin" };
    expect(guardRequest({ ...same, csrfHeader: null })).toEqual({ allowed: false, reason: "csrf" });
    expect(guardRequest({ ...same, csrfCookie: null })).toEqual({ allowed: false, reason: "csrf" });
    expect(guardRequest({ ...same, csrfHeader: "csrf-token-other" })).toEqual({ allowed: false, reason: "csrf" });
  });

  it("exempts only the signed webhook paths", () => {
    const foreign = { ...base, origin: null, secFetchSite: null, csrfCookie: null, csrfHeader: null };
    expect(guardRequest({ ...foreign, pathname: "/api/webhooks/resend/d1" })).toEqual({ allowed: true });
    expect(guardRequest({ ...foreign, pathname: "/api/webhooks-not/x" })).toMatchObject({ allowed: false });
  });
});

describe("the sign-in route", () => {
  beforeEach(() => {
    vi.stubEnv("APP_URL", "https://mail.example.com");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function post(headers: Record<string, string>, cookie?: string) {
    const { POST } = await import("@/app/api/session/route");
    const request = new NextRequest("https://mail.example.com/api/session", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ accessKey: KEY }),
    });
    return POST(request);
  }

  it("refuses a cross-site sign-in before looking at the key", async () => {
    const response = await post({ origin: "https://evil.example.net", [CSRF_HEADER]: "t" }, `${CSRF_COOKIE}=t`);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "CROSS_SITE" });
  });

  it("refuses a sign-in without the CSRF token", async () => {
    const response = await post({ origin: "https://mail.example.com" }, `${CSRF_COOKIE}=t`);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "CSRF" });
  });
});
