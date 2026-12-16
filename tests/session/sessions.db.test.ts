/**
 * Sessions in Postgres, through the web login: only hashes are stored, a
 * changed key ends sessions, and signing out others keeps this browser.
 */
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { hashSessionToken, SessionService } from "@/platform/session";
import { PrismaSessionStore } from "@/platform/session/infrastructure/prisma-session-store";
import { scheduleSessionCleanup, SESSION_CLEANUP_JOB } from "@/platform/session/infrastructure/ended-sessions";
import { handleWorkerJob } from "@/worker/handlers";
import { testWorkerContext } from "../support/context";

const KEY = "an-example-access-key-of-enough-length";
const NEW_KEY = "a-changed-example-access-key-of-length";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient | undefined };
let web: PrismaClient;
let worker: PrismaClient;
let owner: pg.Client;

beforeAll(async () => {
  // The web app's own login, so the test proves its grants are enough.
  web = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.WEB_LOGIN_DATABASE_URL! }) });
  globalForPrisma.prisma = web;
  worker = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.WORKER_DATABASE_URL! }) });
  owner = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await owner.connect();
});

afterAll(async () => {
  globalForPrisma.prisma = undefined;
  await web.$disconnect();
  await worker.$disconnect();
  await owner.end();
});

function service(key: string) {
  return new SessionService({ store: new PrismaSessionStore(), accessKey: () => key });
}

describe("sessions in the database", () => {
  it("keeps only the hash of the token", async () => {
    const result = await service(KEY).signIn({ accessKey: KEY, client: "192.0.2.1", deviceLabel: "Safari on iOS" });
    if (!result.ok) throw new Error("sign-in failed");
    const { rows } = await owner.query("SELECT * FROM public.sessions WHERE id = $1", [result.session.id]);
    expect(rows[0].token_hash).toBe(hashSessionToken(result.token));
    expect(JSON.stringify(rows[0])).not.toContain(result.token);
    expect(JSON.stringify(rows[0])).not.toContain(KEY);
    expect((await service(KEY).resolve(result.token))?.id).toBe(result.session.id);
  });

  it("a changed key ends every session, at once on startup", async () => {
    const before = await service(KEY).signIn({ accessKey: KEY, client: "192.0.2.2", deviceLabel: "Chrome on macOS" });
    if (!before.ok) throw new Error("sign-in failed");
    const changed = service(NEW_KEY);
    expect(await changed.endSessionsOfOldKeys()).toBeGreaterThanOrEqual(1);
    expect(await changed.resolve(before.token)).toBeNull();
    expect(await service(KEY).resolve(before.token)).toBeNull();
    expect(await changed.listSessions()).toEqual([]);
  });

  it("signing out others keeps this browser signed in", async () => {
    const sessions = service(NEW_KEY);
    const results = await Promise.all(
      [1, 2, 3].map((n) => sessions.signIn({ accessKey: NEW_KEY, client: `192.0.2.1${n}`, deviceLabel: "Firefox on Linux" })),
    );
    const [mine, ...others] = results.map((result) => {
      if (!result.ok) throw new Error("sign-in failed");
      return result;
    });
    expect(await sessions.signOutOthers(mine.session.id)).toBe(2);
    expect(await sessions.resolve(mine.token)).not.toBeNull();
    for (const other of others) expect(await sessions.resolve(other.token)).toBeNull();
    await sessions.signOut(mine.token);
    expect(await sessions.resolve(mine.token)).toBeNull();
  });

  it("signs out one other browser and lists the rest with when they were last seen", async () => {
    const sessions = service(NEW_KEY);
    const results = await Promise.all(
      [1, 2].map((n) => sessions.signIn({ accessKey: NEW_KEY, client: `192.0.2.2${n}`, deviceLabel: "Safari on iOS" })),
    );
    const [mine, other] = results.map((result) => {
      if (!result.ok) throw new Error("sign-in failed");
      return result;
    });
    expect((await sessions.listSessions()).map((session) => session.id).sort()).toEqual(
      [mine.session.id, other.session.id].sort(),
    );
    expect(await sessions.signOutSession(other.session.id)).toBe(true);
    expect(await sessions.resolve(other.token)).toBeNull();
    const left = await sessions.listSessions();
    expect(left.map((session) => session.id)).toEqual([mine.session.id]);
    expect(left[0].lastSeenAt).toBeInstanceOf(Date);
    expect(left[0].deviceLabel).toBe("Safari on iOS");
  });

  it("removes sessions that ended over 30 days ago, keeping live ones", async () => {
    const day = 24 * 60 * 60 * 1000;
    const ago = (days: number) => new Date(Date.now() - days * day);
    const rows: Array<[string, Date, Date, Date | null]> = [
      ["Live", ago(2), ago(-28), null],
      ["Expired long ago", ago(70), ago(40), null],
      ["Signed out long ago", ago(50), ago(-5), ago(31)],
      ["Signed out lately", ago(20), ago(-5), ago(29)],
      ["Expired lately", ago(40), ago(10), null],
    ];
    const ids = new Map<string, string>();
    for (const [label, createdAt, expiresAt, revokedAt] of rows) {
      const { rows: inserted } = await owner.query<{ id: string }>(
        `INSERT INTO public.sessions (token_hash, access_key_fingerprint, device_label, created_at, last_seen_at, expires_at, revoked_at)
         VALUES ($1, $2, $3, $4, $4, $5, $6) RETURNING id`,
        [hashSessionToken(`cleanup-${label}`), hashSessionToken(KEY), label, createdAt, expiresAt, revokedAt],
      );
      ids.set(label, inserted[0].id);
    }
    // The worker schedules the cleanup once a day, however often it looks.
    globalForPrisma.prisma = worker;
    try {
      await scheduleSessionCleanup(testWorkerContext());
      await scheduleSessionCleanup(testWorkerContext());
      const jobs = await worker.job.findMany({ where: { type: SESSION_CLEANUP_JOB } });
      expect(jobs).toHaveLength(1);
      const [job] = jobs;
      await handleWorkerJob(testWorkerContext(), {
        id: job.id,
        correlationId: job.correlationId,
        queue: job.queue,
        type: job.type,
        payload: job.payload,
        attemptCount: 1,
        maxAttempts: job.maxAttempts,
        idempotencyKey: job.idempotencyKey,
        leaseOwner: "test",
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
    } finally {
      globalForPrisma.prisma = web;
    }

    const { rows: left } = await owner.query<{ id: string }>(
      "SELECT id FROM public.sessions WHERE id = ANY($1::uuid[])",
      [[...ids.values()]],
    );
    expect(left.map((row) => row.id).sort()).toEqual(
      [ids.get("Live"), ids.get("Signed out lately"), ids.get("Expired lately")].sort(),
    );
  });
});
