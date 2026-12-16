/**
 * Refused attempts reach the audit log as scrubbed security events: a wrong
 * access key, a sign-in paused by the rate limit, and a write from another
 * site or without the CSRF token. Never the key tried, the address or what
 * was sent, and throttled so a guessing run can't flood the log. Runs the
 * real sign-in route and proxy through the web login, on the throwaway
 * loopback Postgres of the guarded migration validation.
 */
import { PrismaPg } from "@prisma/adapter-pg";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const KEY = "an-example-access-key-of-enough-length";
const WRONG = "a-wrong-example-access-key-that-is-long";

vi.mock("@/platform/config/web-environment", () => ({
  getWebEnvironment: () => ({ accessKey: KEY }),
}));

import { PrismaClient } from "@/generated/prisma/client";
import { POST as signIn } from "@/app/api/session/route";
import { proxy } from "@/proxy";
import { listActivity } from "@/modules/activity";
import { recordRefusedAttempt, resetRefusalThrottle } from "@/platform/session/refused-attempts";
import { testContext } from "../support/context";

const ORIGIN = "http://127.0.0.1:3000";
const CSRF = "refused-attempts-csrf-token-0123456789";
const globalForPrisma = globalThis as unknown as { prisma: PrismaClient | undefined };
let web: PrismaClient;

beforeAll(async () => {
  // The web app's own login, so the test proves its grants are enough.
  web = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.WEB_LOGIN_DATABASE_URL! }) });
  globalForPrisma.prisma = web;
});

afterAll(async () => {
  globalForPrisma.prisma = undefined;
  await web.$disconnect();
});

beforeEach(async () => {
  resetRefusalThrottle();
  (globalThis as { batmailSessions?: unknown }).batmailSessions = undefined;
  const owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  await owner.$executeRaw`TRUNCATE public.audit_events`;
  await owner.$disconnect();
});

function signInRequest(accessKey: string, peer: string, headers: Record<string, string> = {}) {
  return new NextRequest(`${ORIGIN}/api/session`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      host: "127.0.0.1:3000",
      "content-type": "application/json",
      "x-csrf-token": CSRF,
      cookie: `batmail_csrf=${CSRF}`,
      "x-batmail-peer": peer,
      ...headers,
    },
    body: JSON.stringify({ accessKey }),
  });
}

async function auditRows() {
  return web.auditEvent.findMany({ orderBy: { createdAt: "asc" } });
}

describe("refused attempts in the audit log", () => {
  it("a wrong key is recorded as a denied sign-in, without the key, once per window", async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await signIn(signInRequest(WRONG, "192.0.2.10"))).status).toBe(401);
    }
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "session.sign_in.wrong_key",
      result: "DENIED",
      reasonCode: "WRONG_KEY",
      actorType: "SYSTEM",
      source: "browser",
      targetId: null,
      safeMetadata: null,
    });
    const written = JSON.stringify(rows);
    expect(written).not.toContain(WRONG);
    expect(written).not.toContain(KEY);
    expect(written).not.toContain("192.0.2.10");

    // Another address is its own entry.
    expect((await signIn(signInRequest(WRONG, "192.0.2.11"))).status).toBe(401);
    expect(await auditRows()).toHaveLength(2);
  });

  it("a sign-in paused by the rate limit is recorded once, and the right key still signs in elsewhere", async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await signIn(signInRequest(WRONG, "198.51.100.7"))).status).toBe(401);
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect((await signIn(signInRequest(KEY, "198.51.100.7"))).status).toBe(429);
    }
    const rows = await auditRows();
    expect(rows.map((row) => [row.action, row.reasonCode, row.result])).toEqual([
      ["session.sign_in.wrong_key", "WRONG_KEY", "DENIED"],
      ["session.sign_in.rate_limited", "RATE_LIMITED", "DENIED"],
    ]);
    expect(JSON.stringify(rows)).not.toContain(KEY);
    expect(JSON.stringify(rows)).not.toContain("198.51.100.7");

    expect((await signIn(signInRequest(KEY, "198.51.100.8"))).status).toBe(204);
    expect((await auditRows()).at(-1)).toMatchObject({ action: "session.sign_in", result: "SUCCEEDED" });
  });

  it("a write from another site or without the CSRF token is refused and recorded, by the proxy and the routes", async () => {
    const crossSite = new NextRequest(`${ORIGIN}/api/emails/bulk`, {
      method: "POST",
      headers: { origin: "https://evil.example.net", host: "127.0.0.1:3000", "x-batmail-peer": "192.0.2.30" },
      body: "{}",
    });
    expect((await proxy(crossSite)).status).toBe(403);
    const noToken = new NextRequest(`${ORIGIN}/api/emails/bulk`, {
      method: "POST",
      headers: { origin: ORIGIN, host: "127.0.0.1:3000", "x-batmail-peer": "192.0.2.30" },
      body: "{}",
    });
    expect((await proxy(noToken)).status).toBe(403);
    // The sign-in route checks again on its own.
    const response = await signIn(signInRequest(KEY, "192.0.2.31", { origin: "https://evil.example.net" }));
    expect(response.status).toBe(403);

    const rows = await auditRows();
    expect(rows.map((row) => [row.action, row.reasonCode, row.result, row.targetType])).toEqual([
      ["security.request_refused", "CROSS_SITE", "DENIED", "request"],
      ["security.request_refused", "CSRF", "DENIED", "request"],
      ["security.request_refused", "CROSS_SITE", "DENIED", "request"],
    ]);
    const written = JSON.stringify(rows);
    expect(written).not.toContain("/api/emails");
    expect(written).not.toContain("evil.example");
    expect(written).not.toContain("192.0.2.3");
  });

  it("a flood from many addresses writes a bounded number of rows", async () => {
    for (let index = 0; index < 120; index += 1) {
      await recordRefusedAttempt({ kind: "wrong-key", client: `203.0.113.${index}` });
    }
    expect(await auditRows()).toHaveLength(50);
  });

  it("Activity's \"what didn't work\" filter shows them in the sign-ins category", async () => {
    await signIn(signInRequest(WRONG, "192.0.2.40"));
    await proxy(
      new NextRequest(`${ORIGIN}/api/labels`, {
        method: "POST",
        headers: { origin: "https://evil.example.net", host: "127.0.0.1:3000", "x-batmail-peer": "192.0.2.40" },
        body: "{}",
      }),
    );
    const problems = await listActivity(testContext(), { problemsOnly: true, limit: 50 });
    expect(problems.data.map((entry) => [entry.messageKey, entry.result, entry.category])).toEqual([
      ["security_request_refused", "denied", "sessions"],
      ["session_sign_in_wrong_key", "denied", "sessions"],
    ]);
    const sessions = await listActivity(testContext(), { category: "sessions", limit: 50 });
    expect(sessions.data).toHaveLength(2);
  });
});
