import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isWorkerJobType,
  jobPayloadSchemas,
  outboxPayloadSchemas,
} from "@/platform/jobs/domain/job-contracts";
import { startWorkerHealthServer } from "@/platform/worker/health";
import { parseWorkerEnvironment } from "@/platform/config/environment";
import { readFileSync } from "node:fs";

describe("worker contracts", () => {
  const servers: Array<ReturnType<typeof startWorkerHealthServer>> = [];

  afterEach(async () => {
    for (const pending of servers.splice(0)) {
      const server = await pending;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("knows exactly the background jobs, and the worker handles each one", () => {
    const types = [
      "mail.process_inbound_receipt",
      "mail.catch_up_domain",
      "mail.read_notice_queue",
      "mail.reconcile_storage",
      "mail.send_message",
      "operations.backup",
      "operations.check_for_update",
      "mail.record_delivered_message_id",
      "mail.purge_message_storage",
      "mail.purge_expired_trash",
      "push.notify_new_mail",
      "push.send_to_device",
      "mail.complete_draft_send",
      "mail.check_draft_attachment",
      "mail.assess_attachment_risks",
      "domains.check_authentication",
      "domains.check_verification",
      "mail.forward_message",
      "mail.delete_draft_attachment_object",
      "sessions.cleanup",
      "jobs.cleanup",
      "mail.check_delivery_statuses",
      "providers.check_keys",
      "domains.check_dns",
    ];
    expect(Object.keys(jobPayloadSchemas).sort()).toEqual([...types].sort());
    expect(Object.keys(outboxPayloadSchemas)).toEqual(["mail.inbound_receipt.queued"]);
    // The old catch-up name is gone for good.
    expect(isWorkerJobType("mail.reconcile_resend_domain")).toBe(false);
    const handlers = readFileSync("src/worker/handlers.ts", "utf8");
    for (const type of types) expect(handlers, type).toContain(`"${type}"`);
  });

  it("runs with the documented worker settings unless told otherwise", () => {
    const base = {
      WORKER_DATABASE_URL: "postgresql://worker:private@database:5432/postgres",
      S3_ENDPOINT: "http://storage.internal:8333",
      S3_ACCESS_KEY_ID: "batmail",
      S3_SECRET_ACCESS_KEY: "private-storage-key",
    };
    expect(parseWorkerEnvironment(base)).toMatchObject({
      host: "127.0.0.1",
      port: 3098,
      pollIntervalMs: 1_000,
      leaseMs: 60_000,
      concurrency: 2,
      reconciliationIntervalMs: 15 * 60_000,
      noticeQueueIntervalMs: 60_000,
    });
    // Health stays on loopback; concurrency stays within 1 to 16.
    expect(() => parseWorkerEnvironment({ ...base, WORKER_HOST: "0.0.0.0" })).toThrow();
    expect(() => parseWorkerEnvironment({ ...base, WORKER_CONCURRENCY: "17" })).toThrow();
    expect(parseWorkerEnvironment({ ...base, WORKER_CONCURRENCY: "16" }).concurrency).toBe(16);
  });

  it("accepts typed references and rejects content-bearing payloads", () => {
    expect(
      jobPayloadSchemas["mail.process_inbound_receipt"].parse({
        receiptId: "01984d40-67d0-7bd1-bb56-34c144230001",
      }),
    ).toEqual({
      receiptId: "01984d40-67d0-7bd1-bb56-34c144230001",
    });
    expect(() =>
      jobPayloadSchemas["mail.process_inbound_receipt"].parse({
        receiptId: "01984d40-67d0-7bd1-bb56-34c144230001",
        subject: "must not enter a job payload",
      }),
    ).toThrow();
    expect(() =>
      outboxPayloadSchemas["mail.inbound_receipt.queued"].parse({
        receiptId: "not-a-uuid",
      }),
    ).toThrow();
    expect(isWorkerJobType("mail.process_inbound_receipt")).toBe(true);
    expect(isWorkerJobType("shell.execute")).toBe(false);
    expect(
      jobPayloadSchemas["mail.reconcile_storage"].parse({
        repairOrphans: false,
      }),
    ).toEqual({
      repairOrphans: false,
      mode: "BATCH",
      limit: 25,
    });
  });

  it("keeps worker liveness and readiness distinct and sanitized", async () => {
    const state = {
      startedAt: new Date(),
      lastPollAt: new Date(),
      stopping: false,
    };
    const pending = startWorkerHealthServer({
      host: "127.0.0.1",
      port: 0,
      state,
      readinessCheck: vi.fn().mockResolvedValue(undefined),
      readinessMaxStalenessMs: 10_000,
    });
    servers.push(pending);
    const server = await pending;
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Worker test server did not bind");
    }

    const live = await fetch(
      `http://127.0.0.1:${address.port}/health/live`,
    );
    const ready = await fetch(
      `http://127.0.0.1:${address.port}/health/ready`,
    );
    expect(live.status).toBe(200);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ok" });

    state.lastPollAt = new Date(0);
    const stale = await fetch(
      `http://127.0.0.1:${address.port}/health/ready`,
    );
    expect(stale.status).toBe(503);
    expect(await stale.json()).toEqual({ status: "unavailable" });
  });
});
