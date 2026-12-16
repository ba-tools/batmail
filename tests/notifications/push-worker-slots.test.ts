import { describe, expect, it, vi } from "vitest";

// stalled push jobs in every worker slot must not stop mail. Two slots
// (the default), two push jobs whose push service never answers, then an
// inbound job: it has to run.

const mocks = vi.hoisted(() => ({
  queue: [] as Array<{ id: string; type: string }>,
  completed: [] as string[],
  failed: [] as Array<{ id: string; code: string }>,
  pushEnvironment: vi.fn(),
}));

vi.mock("@/platform/jobs/infrastructure/job-queue", () => ({
  claimJob: vi.fn(async () => {
    const job = mocks.queue.shift();
    return job ? { ...job, correlationId: "c", payload: {} } : null;
  }),
  completeJob: vi.fn(async (_ctx: unknown, job: { id: string }) => {
    mocks.completed.push(job.id);
    return true;
  }),
  failJob: vi.fn(async (_ctx: unknown, job: { id: string }, failure: { code: string }) => {
    mocks.failed.push({ id: job.id, code: failure.code });
  }),
  renewJobLease: vi.fn(async () => true),
  deadLetterExhaustedJobs: vi.fn(async () => 0),
}));
vi.mock("@/platform/jobs/infrastructure/outbox-relay", () => ({
  claimOutboxEvent: vi.fn(async () => null),
  deadLetterExhaustedOutboxEvents: vi.fn(async () => 0),
  failOutboxEvent: vi.fn(),
  publishOutboxEvent: vi.fn(),
}));
vi.mock("@/platform/config/push-environment", () => ({ getPushEnvironment: mocks.pushEnvironment }));
vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    pushDevice: {
      findFirst: vi.fn(async () => ({ contentMode: "NO_CONTENT", subscriptionVaultItemId: "v" })),
    },
    mailboxItem: {
      findFirst: vi.fn(async () => ({ accountId: "a", account: { emailAddress: "hello@bat.example" }, message: {} })),
      count: vi.fn(async () => 1),
    },
  },
}));
vi.mock("@/platform/vault/infrastructure/vault-items", async (original) => ({
  ...(await original<typeof import("@/platform/vault/infrastructure/vault-items")>()),
  readVaultItem: vi.fn(async () =>
    JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) } }),
  ),
}));
import { runWorkerRuntime } from "@/platform/worker/runtime";
import { sendNewMailToDevice } from "@/modules/notifications/infrastructure/push-notifier";
import type { RequestContext } from "@/platform/context";

// The real notifier, against a push service that never answers.
async function handleJob(ctx: RequestContext, job: { id: string; type: string }) {
  if (job.type === "push.send_to_device") {
    await sendNewMailToDevice(ctx, {
      deviceId: job.id,
      messageId: "m",
      sender: { sendNotification: () => new Promise(() => undefined) } as never,
      deadlineMs: 200,
    });
  }
}

describe("worker slots", () => {
  it("mail still runs after every slot took a stalled push job", async () => {
    mocks.pushEnvironment.mockReturnValue({ publicKey: "P".repeat(87), privateKey: "Q".repeat(43), subject: "https://x.example" });
    mocks.queue.push(
      { id: "push-1", type: "push.send_to_device" },
      { id: "push-2", type: "push.send_to_device" },
      { id: "inbound-1", type: "mail.process_inbound" },
    );
    const controller = new AbortController();
    const running = runWorkerRuntime({
      workerId: "test",
      handleJob: handleJob as never,
      maintenanceTasks: [],
      noticeQueueTasks: [],
      pollIntervalMs: 20,
      leaseMs: 60_000,
      concurrency: 2,
      reconciliationIntervalMs: 60_000,
      noticeQueueIntervalMs: 60_000,
      state: { lastPollAt: null } as never,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(mocks.completed).toContain("inbound-1"), { timeout: 3_000 });
    expect(mocks.failed).toEqual([
      { id: "push-1", code: "PUSH_SERVICE_TIMEOUT" },
      { id: "push-2", code: "PUSH_SERVICE_TIMEOUT" },
    ]);
    controller.abort();
    await running;
  });
});
