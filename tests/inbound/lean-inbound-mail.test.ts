/**
 * Received mail is stored, filed and announced, and nothing more runs on
 * it: no automation after ingestion and no unsubscribe tooling. Provider
 * catch-up runs at worker start, by explicit request, and on the drop-box
 * poll, never as a general background sweep.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { WORKER_JOB_QUEUES, jobPayloadSchemas, outboxPayloadSchemas } from "@/platform/jobs/domain/job-contracts";

const root = process.cwd();
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

describe("lean inbound mail", () => {
  it("has no automation queue, job or outbox event", () => {
    expect([...WORKER_JOB_QUEUES].sort()).toEqual(["inbound", "maintenance", "outbound"]);
    for (const type of [...Object.keys(jobPayloadSchemas), ...Object.keys(outboxPayloadSchemas)]) {
      expect(type).not.toMatch(/automation|unsubscribe/i);
    }
    expect(read("src/modules/inbound/infrastructure/inbound-pipeline.ts")).not.toMatch(/automation/i);
  });

  it("has no automation or unsubscribe surfaces or stored state", () => {
    for (const path of [
      "src/modules/automation",
      "src/app/api/automation",
      "src/app/(app)/automation",
      "src/app/api/unsubscribe",
    ]) {
      expect(existsSync(resolve(root, path)), path).toBe(false);
    }
    const schema = read("prisma/schema.prisma");
    for (const model of ["AutomationRule", "AutomationDecision", "SpamFeedback", "UnsubscribeCandidate"]) {
      expect(schema).not.toContain(`model ${model}`);
    }
    expect(schema).not.toMatch(/\bAUTOMATION\b|\bUNSUBSCRIBE\b/);
  });

  it("catches up with providers at worker start and when asked", () => {
    const workerMain = read("src/worker/main.ts");
    expect(workerMain).toContain("enqueueCatchUpJobs");
    expect(workerMain).toContain("idempotencyScope: `startup:");
    expect(read("src/app/api/mailbox/reconcile/route.ts")).toContain("idempotencyScope: `manual:");
  });
});
