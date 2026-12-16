import type { RequestContext } from "@/platform/context";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import type { ProviderName, SendingProvider } from "@/platform/email-providers/capabilities";

/** Resend reports the id about a second after acceptance (seen 2 Dec 2026). */
export const DELIVERED_MESSAGE_ID_FIRST_LOOK_MS = 5_000;
/**
 * With the queue's backoff, ten looks cover about the first nine minutes; the
 * worker's hourly sweep keeps looking for a week after that.
 */
export const DELIVERED_MESSAGE_ID_MAX_ATTEMPTS = 10;

/**
 * Providers that report the Message-ID they sent with only after acceptance
 * (their `SendingProvider.reportsDeliveredMessageIdLater`).
 */
export const PROVIDERS_REPORTING_DELIVERED_ID_LATER = ["resend"] as const;
/** How long after acceptance the sweep keeps looking (replies can come days later). */
const SWEEP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** One sweep look per send per hour. */
const SWEEP_BUCKET_MS = 60 * 60 * 1000;
const SWEEP_BATCH = 50;
const SWEEP_LOOKUP_CHUNK = 100;
const ACTIVE_JOB_STATUSES = ["PENDING", "RUNNING", "RETRY_SCHEDULED"] as const;

/** Stages the look-up in the transaction that accepted (or recovered) the send. */
export async function stageDeliveredMessageIdLookUp(
  database: Pick<Prisma.TransactionClient, "job">,
  ctx: RequestContext, input: {
    deliveryAttemptId: string;
    now: Date;
    idempotencyKey?: string;
    delayMs?: number;
  },
) {
  await enqueueJob(database, ctx, {
    queue: "outbound",
    type: "mail.record_delivered_message_id",
    payload: { deliveryAttemptId: input.deliveryAttemptId },
    idempotencyKey:
      input.idempotencyKey ?? `record-delivered-message-id:${input.deliveryAttemptId}`,
    maxAttempts: DELIVERED_MESSAGE_ID_MAX_ATTEMPTS,
    runAt: new Date(input.now.getTime() + (input.delayMs ?? DELIVERED_MESSAGE_ID_FIRST_LOOK_MS)),
  });
}

/**
 * The worker's sweep: a send that was accepted or
 * recovered within the last week, through a provider that reports its
 * Message-ID late, still has none, and has no look-up waiting gets another
 * look, at most once an hour. So a look-up outage longer than the job's own
 * retries, or a recovered send, still ends up recorded.
 */
export async function scheduleDeliveredMessageIdLookUps(ctx: RequestContext, now = new Date()) {
  // Every candidate in the window first, then the ones a look-up already
  // covers are skipped, and only then the batch limit applies: a run of
  // skipped sends can't hide an older one that needs a look.
  const attempts = await prisma.deliveryAttempt.findMany({
    where: {
      provider: { in: [...PROVIDERS_REPORTING_DELIVERED_ID_LATER] },
      providerMessageId: { not: null },
      status: { in: ["ACCEPTED", "DELIVERED", "DELAYED", "BOUNCED", "COMPLAINED"] },
      acceptedAt: { gte: new Date(now.getTime() - SWEEP_WINDOW_MS) },
      message: { deliveredRfcMessageId: null, direction: "OUTBOUND" },
    },
    select: { id: true },
    orderBy: { acceptedAt: "desc" },
  });
  if (attempts.length === 0) return 0;
  const covered = new Set<string>();
  for (let index = 0; index < attempts.length; index += SWEEP_LOOKUP_CHUNK) {
    const chunk = attempts.slice(index, index + SWEEP_LOOKUP_CHUNK);
    const jobs = await prisma.job.findMany({
      where: {
        type: "mail.record_delivered_message_id",
        // Waiting, or already refused for a value that isn't a Message-ID.
        OR: [
          { status: { in: [...ACTIVE_JOB_STATUSES] } },
          { status: "DEAD_LETTER", lastErrorCode: "DELIVERED_MESSAGE_ID_INVALID" },
        ],
        AND: {
          OR: chunk.map((attempt) => ({
            payload: { path: ["deliveryAttemptId"], equals: attempt.id },
          })),
        },
      },
      select: { payload: true },
    });
    for (const job of jobs) {
      const id = (job.payload as { deliveryAttemptId?: string }).deliveryAttemptId;
      if (id) covered.add(id);
    }
  }
  const due = attempts.filter((attempt) => !covered.has(attempt.id)).slice(0, SWEEP_BATCH);
  const bucket = Math.floor(now.getTime() / SWEEP_BUCKET_MS);
  for (const attempt of due) {
    await stageDeliveredMessageIdLookUp(prisma, ctx, {
      deliveryAttemptId: attempt.id,
      now,
      delayMs: 0,
      idempotencyKey: `record-delivered-message-id:${attempt.id}:sweep:${bucket}`,
    });
  }
  return due.length;
}

const MESSAGE_ID_PATTERN = /^<[^<>\s@]+@[^<>\s@]+>$/;
const MAX_MESSAGE_ID_LENGTH = 998;

export class DeliveredMessageIdError extends Error {
  constructor(
    public readonly code:
      | "DELIVERY_ATTEMPT_NOT_FOUND"
      | "DELIVERED_MESSAGE_ID_PENDING"
      | "DELIVERED_MESSAGE_ID_INVALID"
      | "PROVIDER_LOOKUP_FAILED",
    public readonly retryable: boolean,
  ) {
    super(code);
    this.name = "DeliveredMessageIdError";
  }
}

/** A Message-ID as a provider reports it, or null when it is not one. */
export function deliveredMessageIdFrom(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > MAX_MESSAGE_ID_LENGTH) return null;
  const bracketed = trimmed.startsWith("<") ? trimmed : `<${trimmed}>`;
  return MESSAGE_ID_PATTERN.test(bracketed) ? bracketed : null;
}

/**
 * Records the Message-ID a sent email went out with, when the provider
 * replaced ours and reports its own only after acceptance (Resend). Replies
 * then thread. Set once: the frozen-content trigger refuses any
 * later change.
 */
export async function recordDeliveredMessageId(ctx: RequestContext, input: {
  deliveryAttemptId: string;
  sending: SendingProvider;
}) {
  const attempt = await prisma.deliveryAttempt.findFirst({
    where: { id: input.deliveryAttemptId },
    select: {
      provider: true,
      providerMessageId: true,
      message: {
        select: { id: true, rfcMessageId: true, deliveredRfcMessageId: true },
      },
    },
  });
  if (!attempt?.providerMessageId) {
    throw new DeliveredMessageIdError("DELIVERY_ATTEMPT_NOT_FOUND", false);
  }
  if (attempt.message.deliveredRfcMessageId) return { recorded: false };

  let record: Awaited<ReturnType<SendingProvider["lookUp"]>>;
  try {
    record = await input.sending.lookUp(attempt.providerMessageId);
  } catch {
    throw new DeliveredMessageIdError("PROVIDER_LOOKUP_FAILED", true);
  }
  if (!record || record.providerMessageId !== attempt.providerMessageId) {
    throw new DeliveredMessageIdError("DELIVERED_MESSAGE_ID_PENDING", true);
  }
  if (!record.deliveredMessageId) {
    throw new DeliveredMessageIdError("DELIVERED_MESSAGE_ID_PENDING", true);
  }
  const delivered = deliveredMessageIdFrom(record.deliveredMessageId);
  if (!delivered) {
    throw new DeliveredMessageIdError("DELIVERED_MESSAGE_ID_INVALID", false);
  }
  if (delivered === attempt.message.rfcMessageId) return { recorded: false };

  return prisma.$transaction(async (transaction) => {
    const updated = await transaction.message.updateMany({
      where: {
        id: attempt.message.id,
        deliveredRfcMessageId: null,
      },
      data: { deliveredRfcMessageId: delivered },
    });
    if (updated.count === 0) return { recorded: false };
    await mergeSentCopyThreads(transaction, ctx, {
      messageId: attempt.message.id,
    });
    await appendAuditEvent(transaction, ctx, {
      action: "mail.send.delivered_id_recorded",
      targetType: "message",
      targetId: attempt.message.id,
      safeMetadata: { provider: attempt.provider as ProviderName },
    });
    return { recorded: true };
  });
}

/**
 * a received copy of this sent message that came in before its
 * delivered Message-ID was known started a thread of its own; that thread
 * joins the sent message's thread now. Call it in the transaction that
 * records the delivered id. The database allows a ready message's thread to
 * change only this way (`private.merge_sent_copy_threads`).
 */
export async function mergeSentCopyThreads(
  transaction: Pick<Prisma.TransactionClient, "$queryRaw" | "auditEvent">,
  ctx: RequestContext, input: {  messageId: string;  },
) {
  const rows = await transaction.$queryRaw<Array<{ moved: number }>>`
    SELECT private.merge_sent_copy_threads(${input.messageId}::uuid) AS moved`;
  const moved = Number(rows[0]?.moved ?? 0);
  if (moved > 0) {
    await appendAuditEvent(transaction as Prisma.TransactionClient, ctx, {
      action: "mail.thread.merge_sent_copy",
      targetType: "message",
      targetId: input.messageId,
      safeMetadata: { affectedCount: moved },
    });
  }
  return moved;
}
