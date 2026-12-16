import crypto from "node:crypto";
import { ZodError } from "zod";
import { workerContext, type RequestContext } from "@/platform/context";
import { classifyError, logPrivateError } from "@/platform/telemetry/safe-logging";
import {
  claimJob,
  completeJob,
  deadLetterExhaustedJobs,
  failJob,
  renewJobLease,
  type ClaimedJob,
} from "@/platform/jobs/infrastructure/job-queue";
import {
  claimOutboxEvent,
  deadLetterExhaustedOutboxEvents,
  failOutboxEvent,
  publishOutboxEvent,
} from "@/platform/jobs/infrastructure/outbox-relay";
import { WorkerJobError } from "@/platform/jobs/domain/job-contracts";
import type { WorkerHealthState } from "@/platform/worker/health";

/** Runs one claimed job. The worker's composition root registers it. */
export type JobHandler = (ctx: RequestContext, job: ClaimedJob) => Promise<void>;

/** Periodic work the worker's composition root registers. */
export type ScheduledTask = (ctx: RequestContext) => Promise<unknown>;

type WorkerRuntimeOptions = {
  workerId: string;
  handleJob: JobHandler;
  /** Run once per reconciliation interval. */
  maintenanceTasks: readonly ScheduledTask[];
  /** Run once per notice-queue interval. */
  noticeQueueTasks: readonly ScheduledTask[];
  pollIntervalMs: number;
  leaseMs: number;
  concurrency: number;
  reconciliationIntervalMs: number;
  /** How often notice queues (SES) are read. */
  noticeQueueIntervalMs: number;
  state: WorkerHealthState;
  signal: AbortSignal;
};

function wait(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timeout = setTimeout(done, milliseconds);
    function done() {
      clearTimeout(timeout);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function jobFailure(error: unknown) {
  if (error instanceof WorkerJobError) {
    return {
      category: error.category,
      code: error.code,
      retryAfterMs: error.retryAfterMs,
    };
  }
  if (error instanceof ZodError) {
    return {
      category: "PERMANENT" as const,
      code: "INVALID_JOB_PAYLOAD",
    };
  }
  return {
    category: "TRANSIENT" as const,
    code: "JOB_EXECUTION_FAILED",
  };
}

async function executeJob(handleJob: JobHandler, job: ClaimedJob, leaseMs: number) {
  const ctx = workerContext(job.correlationId ?? crypto.randomUUID());
  const heartbeat = setInterval(
    () => {
      void renewJobLease(ctx, job, leaseMs).catch((error) => {
        logPrivateError("worker_job_lease_renewal_failed", {
          jobId: job.id,
          correlationId: ctx.correlationId,
          error: classifyError(error),
        });
      });
    },
    Math.max(1_000, Math.floor(leaseMs / 3)),
  );
  heartbeat.unref();
  try {
    await handleJob(ctx, job);
    if (!(await completeJob(ctx, job))) {
      logPrivateError("worker_job_completion_lease_lost", {
        jobId: job.id,
        correlationId: ctx.correlationId,
      });
    }
  } catch (error) {
    const failure = jobFailure(error);
    await failJob(ctx, job, failure);
    logPrivateError("worker_job_failed", {
      jobId: job.id,
      correlationId: ctx.correlationId,
      errorCategory: failure.category,
      errorCode: failure.code,
    });
  } finally {
    clearInterval(heartbeat);
  }
}

async function runJobSlot(
  slot: number,
  options: WorkerRuntimeOptions,
) {
  const leaseOwner = `${options.workerId}:job:${slot}`;
  while (!options.signal.aborted) {
    options.state.lastPollAt = new Date();
    try {
      const job = await claimJob({
        queues: ["inbound", "outbound", "maintenance"],
        leaseOwner,
        leaseMs: options.leaseMs,
      });
      if (job) {
        await executeJob(options.handleJob, job, options.leaseMs);
        continue;
      }
    } catch (error) {
      logPrivateError("worker_job_poll_failed", {
        error: classifyError(error),
      });
    }
    await wait(options.pollIntervalMs, options.signal);
  }
}

async function runOutboxRelay(options: WorkerRuntimeOptions) {
  const leaseOwner = `${options.workerId}:outbox`;
  while (!options.signal.aborted) {
    options.state.lastPollAt = new Date();
    try {
      const event = await claimOutboxEvent({
        topics: ["mail"],
        leaseOwner,
        leaseMs: options.leaseMs,
      });
      if (event) {
        const ctx = workerContext(event.correlationId ?? crypto.randomUUID(), "outbox");
        try {
          await publishOutboxEvent(ctx, event);
        } catch (error) {
          const permanent =
            error instanceof ZodError ||
            (error instanceof Error &&
              error.message === "UNKNOWN_OUTBOX_EVENT_TYPE");
          await failOutboxEvent(ctx, event, {
            category: permanent ? "PERMANENT" : "TRANSIENT",
            code: permanent
              ? "INVALID_OUTBOX_EVENT"
              : "OUTBOX_PUBLICATION_FAILED",
          });
        }
        continue;
      }
    } catch (error) {
      logPrivateError("worker_outbox_poll_failed", {
        error: classifyError(error),
      });
    }
    await wait(options.pollIntervalMs, options.signal);
  }
}

async function runMaintenance(options: WorkerRuntimeOptions) {
  while (!options.signal.aborted) {
    try {
      const ctx = workerContext(crypto.randomUUID(), "scheduler");
      await Promise.all([
        deadLetterExhaustedJobs(),
        deadLetterExhaustedOutboxEvents(),
        ...options.maintenanceTasks.map((task) => task(ctx)),
      ]);
    } catch (error) {
      logPrivateError("worker_maintenance_failed", {
        error: classifyError(error),
      });
    }
    await wait(options.reconciliationIntervalMs, options.signal);
  }
}

async function runNoticeQueues(options: WorkerRuntimeOptions) {
  while (!options.signal.aborted) {
    try {
      const ctx = workerContext(crypto.randomUUID(), "scheduler");
      await Promise.all(options.noticeQueueTasks.map((task) => task(ctx)));
    } catch (error) {
      logPrivateError("worker_notice_queue_schedule_failed", {
        error: classifyError(error),
      });
    }
    await wait(options.noticeQueueIntervalMs, options.signal);
  }
}

export async function runWorkerRuntime(options: WorkerRuntimeOptions) {
  await Promise.all([
    runOutboxRelay(options),
    runMaintenance(options),
    runNoticeQueues(options),
    ...Array.from({ length: options.concurrency }, (_, slot) =>
      runJobSlot(slot, options),
    ),
  ]);
}
