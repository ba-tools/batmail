import { prisma } from "@/platform/db/prisma";
import type { RequestContext } from "@/platform/context";
import type {
  ProviderName,
  SendingProvider,
} from "@/platform/email-providers/capabilities";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import {
  lockDeliveryCorrelation,
  reconcileStoredDeliveryEvents,
} from "@/modules/outbound/infrastructure/delivery-events";
import {
  deliveredMessageIdFrom,
  mergeSentCopyThreads,
  stageDeliveredMessageIdLookUp,
} from "@/modules/outbound/infrastructure/delivered-message-id";

const MAX_PROVIDER_TIME_DRIFT_MS = 30 * 60 * 1000;
const recoverableStatuses = ["SENDING", "UNKNOWN_REQUIRES_REVIEW"] as const;

export class DeliveryRecoveryError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "DeliveryRecoveryError";
  }
}

function normalizeAddress(value: string): string {
  const match = value.match(/<([^<>]+)>/);
  return (match?.[1] ?? value).trim().toLowerCase();
}

function normalizedAddresses(values: string[] | null | undefined): string[] {
  return (values ?? []).map(normalizeAddress).sort();
}

function sameAddresses(
  expected: string[],
  actual: string[] | null | undefined,
): boolean {
  const left = normalizedAddresses(expected);
  const right = normalizedAddresses(actual);
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function recipients(
  rows: Array<{ type: string; address: string; ordinal: number }>,
  type: string,
) {
  return rows
    .filter((recipient) => recipient.type === type)
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((recipient) => recipient.address);
}

export async function inspectOutboundDeliveryRecovery(ctx: RequestContext, input: {
  deliveryAttemptId: string;
  providerMessageId: string;
  sending: SendingProvider;
}) {
  const attempt = await prisma.deliveryAttempt.findFirst({
    where: {
      id: input.deliveryAttemptId,
    },
    include: {
      message: {
        include: {
          recipients: true,
          attachments: true,
          storageObjects: true,
          sendingAccount: { select: { id: true, domainId: true } },
        },
      },
    },
  });
  if (!attempt) throw new DeliveryRecoveryError("DELIVERY_ATTEMPT_NOT_FOUND");
  if (!recoverableStatuses.includes(attempt.status as (typeof recoverableStatuses)[number])) {
    throw new DeliveryRecoveryError("DELIVERY_ATTEMPT_NOT_RECOVERABLE");
  }
  if (!attempt.message.sendingAccount) {
    throw new DeliveryRecoveryError("SENDING_ACCOUNT_NOT_FOUND");
  }
  if (attempt.provider !== input.sending.provider) {
    throw new DeliveryRecoveryError("SENDING_PROVIDER_MISMATCH");
  }
  if (
    attempt.providerMessageId &&
    attempt.providerMessageId !== input.providerMessageId
  ) {
    throw new DeliveryRecoveryError("PROVIDER_MESSAGE_ID_CONFLICT");
  }

  const [storedEvents, jobs] = await Promise.all([
    prisma.providerMailEvent.findMany({
      where: {
        provider: attempt.provider,
        providerMessageId: input.providerMessageId,
        OR: [{ deliveryAttemptId: null }, { deliveryAttemptId: attempt.id }],
      },
      orderBy: [{ occurredAt: "asc" }, { processedAt: "asc" }],
      select: { eventType: true, occurredAt: true },
    }),
    prisma.job.findMany({
      where: {
        type: "mail.send_message",
        payload: {
          path: ["deliveryAttemptId"],
          equals: attempt.id,
        },
      },
      select: { id: true, status: true },
    }),
  ]);
  if (storedEvents.length === 0) {
    throw new DeliveryRecoveryError("SIGNED_PROVIDER_EVENT_NOT_FOUND");
  }

  let providerEmail: Awaited<ReturnType<SendingProvider["lookUp"]>>;
  try {
    providerEmail = await input.sending.lookUp(input.providerMessageId);
  } catch {
    throw new DeliveryRecoveryError("PROVIDER_EMAIL_LOOKUP_FAILED");
  }
  if (!providerEmail) {
    throw new DeliveryRecoveryError("PROVIDER_EMAIL_LOOKUP_FAILED");
  }
  const providerCreatedAt = providerEmail.createdAt;
  const startedAt = attempt.startedAt ?? attempt.createdAt;
  if (
    Number.isNaN(providerCreatedAt.getTime()) ||
    Math.abs(providerCreatedAt.getTime() - startedAt.getTime()) >
      MAX_PROVIDER_TIME_DRIFT_MS
  ) {
    throw new DeliveryRecoveryError("PROVIDER_TIMESTAMP_MISMATCH");
  }
  if (
    providerEmail.providerMessageId !== input.providerMessageId ||
    normalizeAddress(providerEmail.from) !==
      normalizeAddress(attempt.message.fromAddress) ||
    providerEmail.subject !== (attempt.message.subject ?? "") ||
    !sameAddresses(recipients(attempt.message.recipients, "TO"), providerEmail.to) ||
    !sameAddresses(recipients(attempt.message.recipients, "CC"), providerEmail.cc) ||
    !sameAddresses(recipients(attempt.message.recipients, "BCC"), providerEmail.bcc) ||
    !sameAddresses(
      recipients(attempt.message.recipients, "REPLY_TO"),
      providerEmail.replyTo,
    )
  ) {
    throw new DeliveryRecoveryError("PROVIDER_EMAIL_IDENTITY_MISMATCH");
  }

  return {
    attempt,
    providerCreatedAt,
    storedEventCount: storedEvents.length,
    latestStoredEvent: storedEvents.at(-1)?.eventType ?? null,
    providerLastEvent: providerEmail.lastEvent,
    deliveredMessageId: deliveredMessageIdFrom(providerEmail.deliveredMessageId),
    jobs,
  };
}

export async function recoverOutboundDelivery(ctx: RequestContext, input: {
  deliveryAttemptId: string;
  providerMessageId: string;
  sending: SendingProvider;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const evidence = await inspectOutboundDeliveryRecovery(ctx, input);
  const attempt = evidence.attempt;
  const sendingAccount = attempt.message.sendingAccount;
  if (!sendingAccount) {
    throw new DeliveryRecoveryError("SENDING_ACCOUNT_NOT_FOUND");
  }
  if (
    evidence.jobs.some((job) =>
      ["PENDING", "RUNNING", "RETRY_SCHEDULED"].includes(job.status),
    )
  ) {
    throw new DeliveryRecoveryError("DELIVERY_JOB_ACTIVE");
  }
  const jobs = evidence.jobs;

  return prisma.$transaction(async (transaction) => {
    await lockDeliveryCorrelation(transaction, attempt.provider, input.providerMessageId);
    const current = await transaction.deliveryAttempt.findFirst({
      where: { id: attempt.id },
      select: { status: true, providerMessageId: true },
    });
    if (
      !current ||
      !recoverableStatuses.includes(
        current.status as (typeof recoverableStatuses)[number],
      ) ||
      (current.providerMessageId !== null &&
        current.providerMessageId !== input.providerMessageId)
    ) {
      throw new DeliveryRecoveryError("DELIVERY_ATTEMPT_CHANGED");
    }

    await transaction.deliveryAttempt.update({
      where: { id: attempt.id },
      data: {
        status: "ACCEPTED",
        providerMessageId: input.providerMessageId,
        acceptedAt: evidence.providerCreatedAt,
        completedAt: now,
        lastErrorCode: null,
      },
    });
    const recordsDeliveredId = Boolean(
      evidence.deliveredMessageId &&
        evidence.deliveredMessageId !== attempt.message.rfcMessageId &&
        !attempt.message.deliveredRfcMessageId,
    );
    await transaction.message.update({
      where: { id: attempt.message.id },
      data: {
        providerMessageId: input.providerMessageId,
        providerTimestamp: evidence.providerCreatedAt,
        // The Message-ID the provider sent it with, when it replaced ours
        // and reports it on look-up (Resend).
        ...(recordsDeliveredId ? { deliveredRfcMessageId: evidence.deliveredMessageId } : {}),
      },
    });
    // A received copy that came in first joins the sent thread.
    if (recordsDeliveredId) {
      await mergeSentCopyThreads(transaction, ctx, {
        messageId: attempt.message.id,
      });
    }
    // Resend may not know the Message-ID yet: look it up like a normal
    // acceptance does.
    if (
      !evidence.deliveredMessageId &&
      !attempt.message.deliveredRfcMessageId &&
      input.sending.reportsDeliveredMessageIdLater
    ) {
      await stageDeliveredMessageIdLookUp(transaction, ctx, {
        deliveryAttemptId: attempt.id,
        now,
        delayMs: 0,
      });
    }
    const reconciled = await reconcileStoredDeliveryEvents(transaction, ctx, {
      provider: attempt.provider,
      deliveryAttemptId: attempt.id,
      providerMessageId: input.providerMessageId,
      now,
    });
    if (jobs.length > 0) {
      await transaction.job.updateMany({
        where: { id: { in: jobs.map((job) => job.id) } },
        data: {
          status: "SUCCEEDED",
          leaseOwner: null,
          leaseExpiresAt: null,
          lastErrorCategory: null,
          lastErrorCode: null,
          deadLetterReason: null,
          deadLetteredAt: null,
          completedAt: now,
        },
      });
    }
    await appendAuditEvent(transaction, ctx, {
      action: "mail.delivery.recovered",
      targetType: "message",
      targetId: attempt.message.id,
      reasonCode: "SIGNED_PROVIDER_EVIDENCE",
      safeMetadata: {
        accountId: sendingAccount.id,
        provider: attempt.provider as ProviderName,
        providerMessageStored: true,
        affectedCount: evidence.storedEventCount,
      },
      recovery: { reversible: false },
    });
    return {
      status: reconciled.status ?? "ACCEPTED",
      attachedEventCount: reconciled.attached,
      jobCount: jobs.length,
    };
  });
}
