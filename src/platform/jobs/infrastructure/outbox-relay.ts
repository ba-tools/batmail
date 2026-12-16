import type { RequestContext } from "@/platform/context";
import type {
  JobErrorCategory,
  OutboxEventStatus,
  Prisma,
} from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import {
  isWorkerOutboxEventType,
  outboxPayloadSchemas,
} from "@/platform/jobs/domain/job-contracts";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";

export type ClaimedOutboxEvent = {
  id: string;
  correlationId: string;
  topic: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: unknown;
  attemptCount: number;
  maxAttempts: number;
  idempotencyKey: string;
  leaseOwner: string;
  leaseExpiresAt: Date;
};

type OutboxWriter = Pick<Prisma.TransactionClient, "outboxEvent">;

export async function enqueueOutboxEvent(
  database: OutboxWriter,
  ctx: RequestContext, input: {
    topic: string;
    eventType: string;
    aggregateType: string;
    aggregateId: string;
    payload: Prisma.InputJsonValue;
    idempotencyKey: string;
    maxAttempts?: number;
  },
) {
  return database.outboxEvent.upsert({
    where: {
      topic_idempotencyKey: {
        topic: input.topic,
        idempotencyKey: input.idempotencyKey,
      },
    },
    update: {},
    create: { ...input, correlationId: ctx.correlationId },
    select: { id: true, status: true },
  });
}

export async function claimOutboxEvent(input: {
  topics: readonly string[];
  leaseOwner: string;
  leaseMs: number;
  now?: Date;
}): Promise<ClaimedOutboxEvent | null> {
  const now = input.now ?? new Date();
  const leaseExpiresAt = new Date(now.getTime() + input.leaseMs);
  const rows = await prisma.$queryRaw<ClaimedOutboxEvent[]>`
    WITH candidate AS (
      SELECT id
      FROM public.outbox_events
      WHERE
        topic = ANY(${[...input.topics]}::text[])
        AND attempt_count < max_attempts
        AND (
          (
            status IN (
              'PENDING'::"OutboxEventStatus",
              'RETRY_SCHEDULED'::"OutboxEventStatus"
            )
            AND available_at <= ${now}
          )
          OR (
            status = 'RUNNING'::"OutboxEventStatus"
            AND lease_expires_at <= ${now}
          )
        )
      ORDER BY available_at, created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE public.outbox_events AS event
    SET
      status = 'RUNNING'::"OutboxEventStatus",
      attempt_count = event.attempt_count + 1,
      lease_owner = ${input.leaseOwner},
      lease_expires_at = ${leaseExpiresAt},
      last_error_category = NULL,
      last_error_code = NULL
    FROM candidate
    WHERE event.id = candidate.id
    RETURNING
      event.id,
      event.topic,
      event.event_type AS "eventType",
      event.aggregate_type AS "aggregateType",
      event.aggregate_id AS "aggregateId",
      event.payload,
      event.attempt_count AS "attemptCount",
      event.max_attempts AS "maxAttempts",
      event.correlation_id AS "correlationId",
      event.idempotency_key AS "idempotencyKey",
      event.lease_owner AS "leaseOwner",
      event.lease_expires_at AS "leaseExpiresAt"
  `;
  return rows[0] ?? null;
}

export async function publishOutboxEvent(
  ctx: RequestContext, event: ClaimedOutboxEvent,
  now = new Date(),
) {
  if (!isWorkerOutboxEventType(event.eventType)) {
    throw new Error("UNKNOWN_OUTBOX_EVENT_TYPE");
  }

  const payload = outboxPayloadSchemas[event.eventType].parse(event.payload);
  return prisma.$transaction(async (transaction) => {
    if (event.eventType === "mail.inbound_receipt.queued") {
      await enqueueJob(transaction, ctx, {
        queue: "inbound",
        type: "mail.process_inbound_receipt",
        payload: { receiptId: payload.receiptId },
        idempotencyKey: `inbound-receipt:${payload.receiptId}`,
      });
    }

    const published = await transaction.outboxEvent.updateMany({
      where: {
        id: event.id,
        status: "RUNNING",
        leaseOwner: event.leaseOwner,
      },
      data: {
        status: "PUBLISHED",
        leaseOwner: null,
        leaseExpiresAt: null,
        publishedAt: now,
        lastErrorCategory: null,
        lastErrorCode: null,
      },
    });
    if (published.count !== 1) {
      throw new Error("OUTBOX_LEASE_LOST");
    }
  });
}

function retryDelayMs(attemptCount: number) {
  return Math.min(15 * 60_000, 1_000 * 2 ** Math.min(attemptCount - 1, 9));
}

export async function failOutboxEvent(
  ctx: RequestContext, event: ClaimedOutboxEvent,
  failure: {
    category: JobErrorCategory;
    code: string;
  },
  now = new Date(),
) {
  const deadLetter =
    failure.category === "PERMANENT" ||
    event.attemptCount >= event.maxAttempts;
  const status: OutboxEventStatus = deadLetter
    ? "DEAD_LETTER"
    : "RETRY_SCHEDULED";
  const updated = await prisma.outboxEvent.updateMany({
    where: {
      id: event.id,
      status: "RUNNING",
      leaseOwner: event.leaseOwner,
    },
    data: {
      status,
      leaseOwner: null,
      leaseExpiresAt: null,
      availableAt: deadLetter
        ? event.leaseExpiresAt
        : new Date(now.getTime() + retryDelayMs(event.attemptCount)),
      lastErrorCategory: failure.category,
      lastErrorCode: failure.code,
      deadLetterReason: deadLetter ? failure.code : null,
      deadLetteredAt: deadLetter ? now : null,
    },
  });
  return { updated: updated.count === 1, status };
}

export async function deadLetterExhaustedOutboxEvents(
  now = new Date(),
) {
  return prisma.$executeRaw`
    UPDATE public.outbox_events
    SET
      status = 'DEAD_LETTER'::"OutboxEventStatus",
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
      dead_lettered_at = ${now}
    WHERE
      status = 'RUNNING'::"OutboxEventStatus"
      AND lease_expires_at <= ${now}
      AND attempt_count >= max_attempts
  `;
}
