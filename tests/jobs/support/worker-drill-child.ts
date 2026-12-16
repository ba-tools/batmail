// A worker process for the worker-recovery test: the real worker runtime
// with one handler that commits a side effect for the job it is given.
//
//   --mode=die     commits the effect, says so, then hangs until killed
//   --mode=finish  commits the effect (again: it is idempotent) and finishes
//
// Started by tests/jobs/job-queue.db.test.ts with the worker's own login.
import { prisma } from "@/platform/db/prisma";
import { runWorkerRuntime } from "@/platform/worker/runtime";

function argument(name: string) {
  return process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
}

const mode = argument("mode");
const expectedJobId = argument("job-id");
const leaseMs = Number(argument("lease-ms") ?? "1500");
if ((mode !== "die" && mode !== "finish") || !expectedJobId) {
  throw new Error("worker drill child: --mode and --job-id are required");
}

const controller = new AbortController();
process.once("SIGTERM", () => controller.abort());

void runWorkerRuntime({
  workerId: `drill-${mode}-${process.pid}`,
  async handleJob(ctx, job) {
    if (job.id !== expectedJobId) throw new Error("unexpected job");
    // The side effect, keyed by the job so a retry can't double it.
    await prisma.outboxEvent.upsert({
      where: { topic_idempotencyKey: { topic: "drill", idempotencyKey: `worker-effect:${job.id}` } },
      update: {},
      create: {
        topic: "drill",
        eventType: "drill.effect",
        aggregateType: "job",
        aggregateId: job.id,
        payload: { jobId: job.id },
        correlationId: ctx.correlationId,
        idempotencyKey: `worker-effect:${job.id}`,
      },
    });
    if (mode === "die") {
      console.log("effect_committed_before_termination");
      // Still "running" (the lease is renewed) until the process is killed.
      await new Promise(() => {});
    }
    console.log("retry_completed");
  },
  maintenanceTasks: [],
  noticeQueueTasks: [],
  pollIntervalMs: 100,
  leaseMs,
  concurrency: 1,
  reconciliationIntervalMs: 60_000,
  noticeQueueIntervalMs: 60_000,
  state: { startedAt: new Date(), lastPollAt: null, stopping: false },
  signal: controller.signal,
}).finally(() => prisma.$disconnect());
