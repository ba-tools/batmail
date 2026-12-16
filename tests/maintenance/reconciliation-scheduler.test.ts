import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  domainFindMany: vi.fn(),
  rootDomainFindMany: vi.fn(),
  setupFindMany: vi.fn(),
  enqueueJob: vi.fn(),
  auditCreateMany: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
    domain: { findMany: mocks.rootDomainFindMany },
    domainProviderSetup: { findMany: mocks.setupFindMany },
  },
}));

vi.mock("@/platform/jobs/infrastructure/job-queue", () => ({
  enqueueJob: mocks.enqueueJob,
}));

import {
  enqueueCatchUpJobs,
  scheduleDropBoxPolls,
  scheduleMailFetches,
  scheduleStorageVerificationJobs,
  scheduleVerificationChecks,
} from "@/modules/maintenance/infrastructure/reconciliation-scheduler";
import { testContext } from "../support/context";

const ctx = testContext();

describe("lean reconciliation scheduling", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    // One drained setup (future deadline) and one finished (past).
    mocks.setupFindMany.mockResolvedValue([
      { domainId: "domain-draining", provider: "cloudflare", providerState: { drainUntil: new Date(Date.now() + 86_400_000).toISOString() } },
      { domainId: "domain-done", provider: "cloudflare", providerState: { drainUntil: new Date(Date.now() - 1_000).toISOString() } },
      { domainId: "domain-plain", provider: "resend", providerState: {} },
    ]);
    mocks.transaction.mockImplementation(async (callback) =>
      callback({
        domain: { findMany: mocks.domainFindMany },
        domainProviderSetup: { findMany: mocks.setupFindMany },
        auditEvent: { createMany: mocks.auditCreateMany },
      }),
    );
    mocks.enqueueJob.mockResolvedValue({ id: "job-a", status: "PENDING" });
  });

  it("queues receiving domains once for a startup or manual scope", async () => {
    mocks.domainFindMany.mockResolvedValue([
      { id: "domain-a" },
      { id: "domain-b" },
    ]);

    const count = await enqueueCatchUpJobs(ctx, {
      idempotencyScope: "manual:correlation-a",
      now: new Date("2026-08-10T00:00:00.000Z"),
    });

    expect(count).toBe(2);
    expect(mocks.domainFindMany).toHaveBeenCalledWith({
      where: {
        lifecycle: "ACTIVE",
        accounts: { some: { isActive: true } },
        OR: [
          { receivingEnabled: true, receivingConnectionId: { not: null } },
          { providerSetups: { some: { receivingEnabled: true } } },
          // Domains whose old receiver is still being drained.
          { id: { in: ["domain-draining"] } },
        ],
      },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    expect(mocks.enqueueJob).toHaveBeenCalledTimes(2);
    expect(mocks.enqueueJob).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      ctx,
      expect.objectContaining({
        type: "mail.catch_up_domain",
        payload: { domainId: "domain-a" },
        idempotencyKey: "catch-up:domain-a:manual:correlation-a",
      }),
    );
    expect(mocks.auditCreateMany).toHaveBeenCalledOnce();
  });

  it("schedules one daily batch and one weekly full storage check", async () => {
    const now = new Date("2026-08-10T12:00:00.000Z");

    await scheduleStorageVerificationJobs(ctx, now);

    expect(mocks.enqueueJob).toHaveBeenCalledTimes(2);
    expect(mocks.enqueueJob).toHaveBeenCalledWith(
      expect.anything(),
      ctx,
      expect.objectContaining({
        type: "mail.reconcile_storage",
        payload: {
          mode: "BATCH",
          limit: 25,
          repairOrphans: false,
        },
        idempotencyKey: expect.stringContaining("storage-reconcile-batch"),
      }),
    );
    expect(mocks.enqueueJob).toHaveBeenCalledWith(
      expect.anything(),
      ctx,
      expect.objectContaining({
        type: "mail.reconcile_storage",
        payload: { mode: "FULL", repairOrphans: false },
        idempotencyKey: expect.stringContaining("storage-reconcile-full"),
      }),
    );
  });

  it("polls each drop-box domain once per ten minutes", async () => {
    mocks.rootDomainFindMany.mockResolvedValue([
      { id: "domain-a" },
    ]);

    const count = await scheduleDropBoxPolls(ctx, new Date("2026-08-10T12:05:00.000Z"));
    await scheduleDropBoxPolls(ctx, new Date("2026-08-10T12:09:59.000Z"));
    await scheduleDropBoxPolls(ctx, new Date("2026-08-10T12:10:00.000Z"));

    expect(count).toBe(1);
    expect(mocks.rootDomainFindMany).toHaveBeenCalledWith({
      where: {
        lifecycle: "ACTIVE",
        accounts: { some: { isActive: true } },
        OR: [
          { providerSetups: { some: { provider: { in: ["cloudflare"] }, receivingEnabled: true } } },
          { id: { in: ["domain-draining"] } },
        ],
      },
      select: { id: true },
    });
    expect(mocks.enqueueJob).toHaveBeenCalledWith(
      expect.anything(),
      ctx,
      expect.objectContaining({
        type: "mail.catch_up_domain",
        payload: { domainId: "domain-a", pollingOnly: true },
      }),
    );
    const keys = mocks.enqueueJob.mock.calls.map(([, , job]) => job.idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("fetches mail once per interval, and looks at everything once an hour", async () => {
    mocks.rootDomainFindMany.mockResolvedValue([{ id: "domain-a" }]);
    const minute = 60_000;
    expect(await scheduleMailFetches(ctx, minute, new Date("2026-08-10T12:05:00.000Z"))).toBe(1);
    await scheduleMailFetches(ctx, minute, new Date("2026-08-10T12:05:59.000Z"));
    await scheduleMailFetches(ctx, minute, new Date("2026-08-10T12:06:00.000Z"));
    const jobs = mocks.enqueueJob.mock.calls.map(([, , job]) => job);
    expect(jobs.every((job) => job.type === "mail.catch_up_domain")).toBe(true);
    const recent = jobs.filter((job) => job.payload.recentOnly).map((job) => job.idempotencyKey);
    const full = jobs.filter((job) => !job.payload.recentOnly).map((job) => job.idempotencyKey);
    expect(recent[0]).toBe(recent[1]);
    expect(recent[2]).not.toBe(recent[0]);
    expect(new Set(full).size).toBe(1);
    const { where } = mocks.rootDomainFindMany.mock.calls[0]![0];
    expect(where).toMatchObject({ lifecycle: "ACTIVE", accounts: { some: { isActive: true } } });
    expect(where.OR[0].providerSetups.some).toMatchObject({ provider: { in: ["resend"] }, receivingEnabled: true });
  });

  it("looks up the DNS records of domains that are due, at most once per five minutes", async () => {
    mocks.rootDomainFindMany.mockResolvedValue([{ id: "domain-a" }]);
    for (const time of ["12:00:00", "12:04:59", "12:05:00"]) {
      expect(await scheduleVerificationChecks(ctx, new Date(`2026-08-10T${time}.000Z`))).toBe(1);
    }
    expect(mocks.rootDomainFindMany.mock.calls.at(-1)![0].where).toEqual({
      lifecycle: "ACTIVE",
      verified: false,
      dnsCheckNextAt: { lte: new Date("2026-08-10T12:05:00.000Z") },
    });
    const jobs = mocks.enqueueJob.mock.calls.map(([, , job]) => job);
    expect(jobs[0]).toMatchObject({ type: "domains.check_verification", payload: { domainId: "domain-a" } });
    expect(jobs[0].idempotencyKey).toBe(jobs[1].idempotencyKey);
    expect(jobs[2].idempotencyKey).not.toBe(jobs[0].idempotencyKey);
  });
});
