/**
 * The Postgres job queue: claims skip locked rows, count the attempt before
 * the work, renew and lose leases, retry by category with bounded attempts
 * and dead letters. Then the worker-recovery drill: a real worker process
 * killed after committing a side effect, whose job another worker takes
 * over once the lease lapses, with the effect still made once. Runs on the
 * throwaway loopback Postgres of the guarded migration validation.
 */
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/platform/db/prisma";
import {
  claimJob,
  completeJob,
  deadLetterExhaustedJobs,
  enqueueJob,
  failJob,
  renewJobLease,
} from "@/platform/jobs/infrastructure/job-queue";
import { testWorkerContext } from "../support/context";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const ctx = testWorkerContext();

async function enqueue(queue: string, key: string = crypto.randomUUID(), maxAttempts = 3) {
  return enqueueJob(prisma, ctx, {
    queue,
    type: "mail.reconcile_storage",
    payload: {},
    idempotencyKey: key,
    maxAttempts,
  });
}

function queueName() {
  return `queue-${crypto.randomBytes(4).toString("hex")}`;
}

beforeEach(async () => {
  await prisma.job.deleteMany({});
});

describe("the job queue", () => {
  it("keeps one job per queue and idempotency key", async () => {
    const queue = queueName();
    const first = await enqueue(queue, "same");
    const second = await enqueue(queue, "same");
    expect(second.id).toBe(first.id);
    expect(await prisma.job.count({ where: { queue } })).toBe(1);
    // The same key on another queue is another job.
    expect((await enqueue(queueName(), "same")).id).not.toBe(first.id);
  });

  it("hands each job to one worker, even when they claim at the same moment", async () => {
    const queue = queueName();
    await Promise.all([enqueue(queue), enqueue(queue), enqueue(queue)]);
    const claims = await Promise.all(
      Array.from({ length: 6 }, (_, slot) => claimJob({ queues: [queue], leaseOwner: `slot-${slot}`, leaseMs: 60_000 })),
    );
    const claimed = claims.filter((job) => job !== null);
    expect(claimed).toHaveLength(3);
    expect(new Set(claimed.map((job) => job.id)).size).toBe(3);
    // The attempt is counted when the job is claimed, before any work.
    expect(claimed.every((job) => job.attemptCount === 1)).toBe(true);
    expect(await prisma.job.count({ where: { queue, status: "RUNNING", attemptCount: 1 } })).toBe(3);
  });

  it("renews a lease only for its owner, and a worker that lost its lease can't finish the job", async () => {
    const queue = queueName();
    await enqueue(queue);
    const start = new Date();
    const first = (await claimJob({ queues: [queue], leaseOwner: "first", leaseMs: 1_000, now: start }))!;
    expect(await renewJobLease(ctx, first, 1_000, new Date(start.getTime() + 500))).toBe(true);
    // The lease lapses; another worker takes the job over.
    const later = new Date(start.getTime() + 5_000);
    const second = (await claimJob({ queues: [queue], leaseOwner: "second", leaseMs: 60_000, now: later }))!;
    expect(second.id).toBe(first.id);
    expect(second.attemptCount).toBe(2);
    expect(await renewJobLease(ctx, first, 1_000, later)).toBe(false);
    expect(await completeJob(ctx, first)).toBe(false);
    expect((await failJob(ctx, first, { category: "TRANSIENT", code: "LATE" })).updated).toBe(false);
    expect(await completeJob(ctx, second)).toBe(true);
    expect(await prisma.job.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({
      status: "SUCCEEDED",
      attemptCount: 2,
      leaseOwner: null,
    });
  });

  it("retries transient and rate-limited failures later, and dead-letters permanent ones at once", async () => {
    const queue = queueName();
    // A moment ahead of the database's clock, so jobs made below are due.
    const now = new Date(Date.now() + 5_000);
    await enqueue(queue, "transient");
    const transient = (await claimJob({ queues: [queue], leaseOwner: "w", leaseMs: 60_000, now }))!;
    expect(await failJob(ctx, transient, { category: "TRANSIENT", code: "PROVIDER_TIMEOUT" }, now)).toEqual({
      updated: true,
      status: "RETRY_SCHEDULED",
    });
    const retried = await prisma.job.findUniqueOrThrow({ where: { id: transient.id } });
    expect(retried.runAt.getTime()).toBeGreaterThan(now.getTime());
    expect(retried).toMatchObject({ lastErrorCategory: "TRANSIENT", lastErrorCode: "PROVIDER_TIMEOUT", leaseOwner: null });
    // Not before its time.
    expect(await claimJob({ queues: [queue], leaseOwner: "w", leaseMs: 60_000, now })).toBeNull();

    await enqueue(queue, "limited");
    const limited = (await claimJob({ queues: [queue], leaseOwner: "w", leaseMs: 60_000, now }))!;
    await failJob(ctx, limited, { category: "RATE_LIMITED", code: "PROVIDER_RATE_LIMITED", retryAfterMs: 90_000 }, now);
    expect((await prisma.job.findUniqueOrThrow({ where: { id: limited.id } })).runAt.getTime()).toBe(now.getTime() + 90_000);

    await enqueue(queue, "permanent");
    const permanent = (await claimJob({ queues: [queue], leaseOwner: "w", leaseMs: 60_000, now }))!;
    expect((await failJob(ctx, permanent, { category: "PERMANENT", code: "INVALID_JOB_PAYLOAD" }, now)).status).toBe("DEAD_LETTER");
    expect(await prisma.job.findUniqueOrThrow({ where: { id: permanent.id } })).toMatchObject({
      status: "DEAD_LETTER",
      deadLetterReason: "INVALID_JOB_PAYLOAD",
    });
  });

  it("stops after its last attempt, and dead-letters a job whose last lease lapsed", async () => {
    const queue = queueName();
    await enqueue(queue, "bounded", 2);
    let at = Date.now();
    const one = (await claimJob({ queues: [queue], leaseOwner: "w", leaseMs: 1_000, now: new Date(at) }))!;
    await failJob(ctx, one, { category: "TRANSIENT", code: "FLAKY" }, new Date(at));
    at += 20 * 60_000;
    const two = (await claimJob({ queues: [queue], leaseOwner: "w", leaseMs: 1_000, now: new Date(at) }))!;
    expect(two.attemptCount).toBe(2);
    expect((await failJob(ctx, two, { category: "TRANSIENT", code: "FLAKY" }, new Date(at))).status).toBe("DEAD_LETTER");

    // A worker died during the last attempt: the lease lapses, nobody may
    // claim it again, and the sweep records why it stopped.
    await enqueue(queue, "abandoned", 1);
    const abandoned = (await claimJob({ queues: [queue], leaseOwner: "dead", leaseMs: 1_000, now: new Date(at) }))!;
    at += 10_000;
    expect(await claimJob({ queues: [queue], leaseOwner: "w", leaseMs: 1_000, now: new Date(at) })).toBeNull();
    expect(await deadLetterExhaustedJobs(new Date(at))).toBeGreaterThanOrEqual(1);
    expect(await prisma.job.findUniqueOrThrow({ where: { id: abandoned.id } })).toMatchObject({
      status: "DEAD_LETTER",
      deadLetterReason: "LEASE_EXPIRED_AFTER_MAX_ATTEMPTS",
      lastErrorCategory: "AMBIGUOUS",
    });
  });
});

function waitForOutput(child: ChildProcess, marker: string, timeoutMs = 60_000) {
  return new Promise<void>((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error(`worker child timed out: ${output}`)), timeoutMs);
    child.stdout?.on("data", (chunk) => {
      output += String(chunk);
      if (output.includes(marker)) {
        clearTimeout(timeout);
        resolve();
      }
    });
    child.stderr?.on("data", (chunk) => {
      output += String(chunk);
    });
    child.once("exit", (code) => {
      if (!output.includes(marker)) {
        clearTimeout(timeout);
        reject(new Error(`worker child exited ${code ?? "by signal"}: ${output}`));
      }
    });
  });
}

function spawnWorker(mode: "die" | "finish", jobId: string) {
  return spawn(
    process.execPath,
    ["--import", "tsx", "tests/jobs/support/worker-drill-child.ts", `--mode=${mode}`, `--job-id=${jobId}`, "--lease-ms=1500"],
    {
      cwd: process.cwd(),
      // The worker's own login, as the worker process runs.
      env: { ...process.env, DATABASE_URL: process.env.WORKER_DATABASE_URL },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

function exited(child: ChildProcess) {
  return new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });
}

describe("a worker killed mid-job", () => {
  it("leaves its job to another worker once the lease lapses, and the side effect happens once", async () => {
    const created = await enqueueJob(prisma, ctx, {
      queue: "maintenance",
      type: "mail.reconcile_storage",
      payload: {},
      idempotencyKey: `worker-recovery:${crypto.randomUUID()}`,
      maxAttempts: 3,
    });
    const first = spawnWorker("die", created.id);
    let retry: ChildProcess | null = null;
    try {
      await waitForOutput(first, "effect_committed_before_termination");
      // While it hangs, its heartbeat keeps the job its own.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(await prisma.job.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({
        status: "RUNNING",
        attemptCount: 1,
      });
      first.kill("SIGKILL");
      await exited(first);

      retry = spawnWorker("finish", created.id);
      await waitForOutput(retry, "retry_completed");
      let job = await prisma.job.findUniqueOrThrow({ where: { id: created.id } });
      for (let tries = 0; job.status !== "SUCCEEDED" && tries < 50; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        job = await prisma.job.findUniqueOrThrow({ where: { id: created.id } });
      }
      expect(job).toMatchObject({ status: "SUCCEEDED", attemptCount: 2 });
      expect(
        await prisma.outboxEvent.count({ where: { topic: "drill", idempotencyKey: `worker-effect:${created.id}` } }),
      ).toBe(1);
    } finally {
      if (first.exitCode === null && first.signalCode === null) first.kill("SIGKILL");
      if (retry) {
        retry.kill("SIGTERM");
        await exited(retry);
      }
    }
  });
});
