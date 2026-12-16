import type { RequestContext } from "@/platform/context";
import type {
  JobErrorCategory,
  JobStatus,
  Prisma,
} from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";

export type ClaimedJob = {
  id: string;
  correlationId: string;
  queue: string;
  type: string;
  payload: unknown;
  attemptCount: number;
  maxAttempts: number;
  idempotencyKey: string;
  leaseOwner: string;
  leaseExpiresAt: Date;
};

type JobWriter = Pick<Prisma.TransactionClient, "job">;

export async function enqueueJob(
  database: JobWriter,
  ctx: RequestContext, input: {
    queue: string;
    type: string;
    payload: Prisma.InputJsonValue;
    idempotencyKey: string;
    priority?: number;
    maxAttempts?: number;
    runAt?: Date;
  },
) {
  return database.job.upsert({
    where: {
      queue_idempotencyKey: {
        queue: input.queue,
        idempotencyKey: input.idempotencyKey,
      },
    },
    update: {},
    create: {
      queue: input.queue,
      type: input.type,
      payload: input.payload,
      correlationId: ctx.correlationId,
      idempotencyKey: input.idempotencyKey,
      priority: input.priority,
      maxAttempts: input.maxAttempts,
      runAt: input.runAt,
    },
    select: {
      id: true,
      status: true,
    },
  });
}

export async function claimJob(input: {
  queues: readonly string[];
  leaseOwner: string;
  leaseMs: number;
  now?: Date;
}): Promise<ClaimedJob | null> {
  const now = input.now ?? new Date();
  const leaseExpiresAt = new Date(now.getTime() + input.leaseMs);
  const rows = await prisma.$queryRaw<ClaimedJob[]>`
    WITH candidate AS (
      SELECT id
      FROM public.jobs
      WHERE
        queue = ANY(${[...input.queues]}::text[])
        AND attempt_count < max_attempts
        AND (
          (
            status IN (
              'PENDING'::"JobStatus",
              'RETRY_SCHEDULED'::"JobStatus"
            )
            AND run_at <= ${now}
          )
          OR (
            status = 'RUNNING'::"JobStatus"
            AND lease_expires_at <= ${now}
          )
        )
      ORDER BY priority DESC, run_at, created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE public.jobs AS job
    SET
      status = 'RUNNING'::"JobStatus",
      attempt_count = job.attempt_count + 1,
      lease_owner = ${input.leaseOwner},
      lease_expires_at = ${leaseExpiresAt},
      last_error_category = NULL,
      last_error_code = NULL,
      dead_letter_reason = NULL,
      dead_lettered_at = NULL,
      updated_at = ${now}
    FROM candidate
    WHERE job.id = candidate.id
    RETURNING
      job.id,
      job.queue,
      job.type,
      job.payload,
      job.attempt_count AS "attemptCount",
      job.max_attempts AS "maxAttempts",
      job.correlation_id AS "correlationId",
      job.idempotency_key AS "idempotencyKey",
      job.lease_owner AS "leaseOwner",
      job.lease_expires_at AS "leaseExpiresAt"
  `;
  return rows[0] ?? null;
}

export async function renewJobLease(
  ctx: RequestContext, job: ClaimedJob,
  leaseMs: number,
  now = new Date(),
) {
  const renewed = await prisma.job.updateMany({
    where: {
      id: job.id,
      status: "RUNNING",
      leaseOwner: job.leaseOwner,
    },
    data: {
      leaseExpiresAt: new Date(now.getTime() + leaseMs),
    },
  });
  return renewed.count === 1;
}

export async function completeJob(
  ctx: RequestContext, job: ClaimedJob,
  now = new Date(),
) {
  const completed = await prisma.job.updateMany({
    where: {
      id: job.id,
      status: "RUNNING",
      leaseOwner: job.leaseOwner,
    },
    data: {
      status: "SUCCEEDED",
      leaseOwner: null,
      leaseExpiresAt: null,
      completedAt: now,
      lastErrorCategory: null,
      lastErrorCode: null,
    },
  });
  return completed.count === 1;
}

function retryDelayMs(attemptCount: number) {
  return Math.min(15 * 60_000, 1_000 * 2 ** Math.min(attemptCount - 1, 9));
}

export async function failJob(
  ctx: RequestContext, job: ClaimedJob,
  failure: {
    category: JobErrorCategory;
    code: string;
    retryAfterMs?: number;
  },
  now = new Date(),
) {
  const deadLetter =
    failure.category === "PERMANENT" ||
    job.attemptCount >= job.maxAttempts;
  const status: JobStatus = deadLetter
    ? "DEAD_LETTER"
    : "RETRY_SCHEDULED";
  const updated = await prisma.job.updateMany({
    where: {
      id: job.id,
      status: "RUNNING",
      leaseOwner: job.leaseOwner,
    },
    data: {
      status,
      leaseOwner: null,
      leaseExpiresAt: null,
      runAt: deadLetter
        ? job.leaseExpiresAt
        : new Date(
            now.getTime() +
              (failure.retryAfterMs ?? retryDelayMs(job.attemptCount)),
          ),
      lastErrorCategory: failure.category,
      lastErrorCode: failure.code,
      deadLetterReason: deadLetter ? failure.code : null,
      deadLetteredAt: deadLetter ? now : null,
    },
  });
  return { updated: updated.count === 1, status };
}

export async function deadLetterExhaustedJobs(now = new Date()) {
  const result = await prisma.$executeRaw`
    UPDATE public.jobs
    SET
      status = 'DEAD_LETTER'::"JobStatus",
      lease_owner = NULL,
      lease_expires_at = NULL,
      last_error_category = COALESCE(
        last_error_category,
        'AMBIGUOUS'::"JobErrorCategory"
      ),
      last_error_code = COALESCE(
        last_error_code,
        'LEASE_EXPIRED_AFTER_MAX_ATTEMPTS'
      ),
      dead_letter_reason = 'LEASE_EXPIRED_AFTER_MAX_ATTEMPTS',
      dead_lettered_at = ${now},
      updated_at = ${now}
    WHERE
      status = 'RUNNING'::"JobStatus"
      AND lease_expires_at <= ${now}
      AND attempt_count >= max_attempts
  `;
  return result;
}
