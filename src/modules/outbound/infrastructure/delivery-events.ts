import { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import { suppressFromOutcomes } from "@/modules/deliverability";
import {
  MAX_OUTCOMES,
  readOutcomes,
  type RecipientOutcome,
} from "@/platform/email-providers/recipient-outcomes";
import {
  PROVIDER_NAMES,
  type DeliveryEvent,
  type ProviderName,
} from "@/platform/email-providers/capabilities";

type DeliveryEventDatabase = Pick<
  Prisma.TransactionClient,
  "$executeRaw" | "$queryRaw" | "deliveryAttempt" | "providerMailEvent" | "auditEvent"
>;


function providerName(value: string): ProviderName | null {
  return (PROVIDER_NAMES as readonly string[]).includes(value) ? (value as ProviderName) : null;
}

/**
 * Suppresses what events reaching their send say: hard bounces and
 * complaints, for addresses the send really went to.
 */
async function suppressFromEvents(
  database: DeliveryEventDatabase,
  ctx: RequestContext, input: {
    provider: string;
    deliveryAttemptId: string;
    outcomes: readonly RecipientOutcome[];
  },
) {
  const provider = providerName(input.provider);
  if (!provider || input.outcomes.length === 0) return;
  await suppressFromOutcomes(database, ctx, {
    deliveryAttemptId: input.deliveryAttemptId,
    provider,
    outcomes: input.outcomes,
  });
}

export class DeliveryEventError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "DeliveryEventError";
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

/**
 * Provider acceptance and event matching for one provider message share
 * this transaction-scoped lock.
 */
export async function lockDeliveryCorrelation(
  database: Pick<Prisma.TransactionClient, "$executeRaw">,
  provider: string,
  providerMessageId: string,
) {
  await database.$executeRaw`
    SELECT pg_advisory_xact_lock(
      hashtextextended(${`${provider}:${providerMessageId}`}, 0)
    )
  `;
}

/**
 * Attaches events that arrived before their attempt existed, then lets the
 * newest event decide the attempt's state. A provider message id is unique
 * at its provider, so events match on it whichever domain's webhook they
 * came through.
 */
export async function reconcileStoredDeliveryEvents(
  database: DeliveryEventDatabase,
  ctx: RequestContext, input: {
    provider: string;
    deliveryAttemptId: string;
    providerMessageId: string;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  // Events that came before their send: what they say about recipients is
  // acted on as they join it (the caller holds the correlation lock).
  const waiting = await database.providerMailEvent.findMany({
    where: {
      provider: input.provider,
      providerMessageId: input.providerMessageId,
      deliveryAttemptId: null,
    },
    select: { recipientOutcomes: true },
  });
  const attached = await database.providerMailEvent.updateMany({
    where: {
      provider: input.provider,
      providerMessageId: input.providerMessageId,
      deliveryAttemptId: null,
    },
    data: { deliveryAttemptId: input.deliveryAttemptId },
  });
  await suppressFromEvents(database, ctx, {
    provider: input.provider,
    deliveryAttemptId: input.deliveryAttemptId,
    outcomes: (waiting ?? []).flatMap((event) => readOutcomes(event.recipientOutcomes)),
  });
  const latest = await database.providerMailEvent.findFirst({
    where: {
      deliveryAttemptId: input.deliveryAttemptId,
      deliveryStatus: { not: null },
    },
    orderBy: [{ occurredAt: "desc" }, { processedAt: "desc" }, { id: "desc" }],
    select: { eventType: true, deliveryStatus: true },
  });
  const status = latest?.deliveryStatus;
  if (!latest || !status) {
    return { attached: attached.count, status: null };
  }
  await database.deliveryAttempt.update({
    where: { id: input.deliveryAttemptId },
    data: {
      status,
      providerEventType: latest.eventType,
      reconciledAt: now,
      completedAt:
        status === "DELAYED" || status === "ACCEPTED" ? undefined : now,
      lastErrorCode: status === "FAILED" ? latest.eventType : null,
    },
  });
  return { attached: attached.count, status };
}

async function matchAttempt(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext, input: {  provider: string; providerMessageId: string;  },
) {
  const attempt = await transaction.deliveryAttempt.findFirst({
    where: {
      provider: input.provider,
      providerMessageId: input.providerMessageId,
    },
    select: { id: true, messageId: true },
  });
  return attempt;
}

async function applyToAttempt(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext, input: {
    provider: ProviderName;
    providerMessageId: string;
  },
  attempt: { id: string; messageId: string },
  outcomes: readonly RecipientOutcome[] = [],
) {
  await suppressFromEvents(transaction, ctx, {
    provider: input.provider,
    deliveryAttemptId: attempt.id,
    outcomes,
  });
  await reconcileStoredDeliveryEvents(transaction, ctx, {
    provider: input.provider,
    deliveryAttemptId: attempt.id,
    providerMessageId: input.providerMessageId,
  });
  await appendAuditEvent(transaction, ctx, {
    action: "mail.delivery.update",
    targetType: "message",
    targetId: attempt.messageId,
    safeMetadata: { provider: input.provider },
  });
}

/** Stores one signed delivery event and applies it when its attempt exists. */
export async function recordDeliveryEvent(ctx: RequestContext, input: {
  domainId: string;
  provider: ProviderName;
  event: DeliveryEvent;
  payloadHash: string;
}) {
  const scope = {
    provider: input.provider,
    providerMessageId: input.event.providerMessageId,
    correlationId: ctx.correlationId,
  };
  const outcomes = (input.event.recipients ?? []).slice(0, MAX_OUTCOMES);
  try {
    const matched = await prisma.$transaction(async (transaction) => {
      await lockDeliveryCorrelation(transaction, input.provider, input.event.providerMessageId);
      const attempt = await matchAttempt(transaction, ctx, scope);
      await transaction.providerMailEvent.create({
        data: {
          domainId: input.domainId,
          deliveryAttemptId: attempt?.id,
          provider: input.provider,
          providerEventId: input.event.providerEventId,
          providerMessageId: input.event.providerMessageId,
          eventType: input.event.eventType,
          deliveryStatus: input.event.status,
          payloadHash: input.payloadHash,
          occurredAt: input.event.occurredAt,
          recipientOutcomes: outcomes,
        },
      });
      if (attempt) await applyToAttempt(transaction, ctx, scope, attempt, outcomes);
      return Boolean(attempt);
    });
    return { duplicate: false, matched };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    const existing = await prisma.providerMailEvent.findUnique({
      where: {
        domainId_provider_providerEventId: {
          domainId: input.domainId,
          provider: input.provider,
          providerEventId: input.event.providerEventId,
        },
      },
      select: { payloadHash: true, deliveryAttemptId: true },
    });
    if (!existing || existing.payloadHash !== input.payloadHash) {
      throw new DeliveryEventError("REPLAY_PAYLOAD_MISMATCH");
    }
    if (existing.deliveryAttemptId !== null) {
      return { duplicate: true, matched: true };
    }
    const matched = await prisma.$transaction(async (transaction) => {
      await lockDeliveryCorrelation(transaction, input.provider, input.event.providerMessageId);
      const attempt = await matchAttempt(transaction, ctx, scope);
      if (!attempt) return false;
      await applyToAttempt(transaction, ctx, scope, attempt);
      return true;
    });
    return { duplicate: true, matched };
  }
}
