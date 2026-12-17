import { recordHealthy, recordUnhealthy } from "@/platform/health/infrastructure/health-signals";
import { suppressFromOutcomes } from "@/modules/deliverability";
import type { RequestContext } from "@/platform/context";
import type { RecipientOutcome } from "@/platform/email-providers/recipient-outcomes";
import crypto from "node:crypto";
import type { DeliveryStatus } from "@/generated/prisma/enums";
import { prisma } from "@/platform/db/prisma";
import { readMailObject } from "@/platform/storage/mail-objects";
import { lockDomainShared } from "@/modules/domains";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import {
  mergeSentCopyThreads,
  stageDeliveredMessageIdLookUp,
} from "@/modules/outbound/infrastructure/delivered-message-id";
import {
  lockDeliveryCorrelation,
  reconcileStoredDeliveryEvents,
} from "@/modules/outbound/infrastructure/delivery-events";
import {
  ProviderSendError,
  type FrozenOutboundMessage,
  type ProviderName,
  type SendingProvider,
} from "@/platform/email-providers/capabilities";

export class OutboundDeliveryError extends Error {
  constructor(
    public readonly category:
      | "TRANSIENT"
      | "PERMANENT"
      | "AMBIGUOUS"
      | "RATE_LIMITED",
    public readonly code: string,
  ) {
    super(code);
    this.name = "OutboundDeliveryError";
  }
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

// Only an attempt still being sent changes: a worker that lost a race (its
// lease lapsed while it waited on the provider) never undoes another's
// acceptance, or reopens an attempt that ended.
const OPEN_STATUSES: DeliveryStatus[] = ["QUEUED", "SENDING"];
const SENT_STATUSES: DeliveryStatus[] = ["ACCEPTED", "DELIVERED", "BOUNCED", "COMPLAINED"];

function updateIfOpen(
  attemptId: string,
  data: Parameters<typeof prisma.deliveryAttempt.updateMany>[0]["data"],
) {
  return prisma.deliveryAttempt.updateMany({
    where: { id: attemptId, status: { in: OPEN_STATUSES } },
    data,
  });
}

/**
 * Sends one frozen attempt through its sending provider:
 * retried only inside the provider's idempotency window, never resent after
 * an ambiguous outcome, and the reservation and history are never deleted.
 */
export async function deliverAttempt(ctx: RequestContext, input: {
  deliveryAttemptId: string;
  sending: SendingProvider;
  now?: Date;
  boundaryHooks?: {
    afterReservationStarted?: () => void;
    afterProviderAccepted?: () => void;
    afterAcceptanceCommitted?: () => void;
  };
}) {
  const now = input.now ?? new Date();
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
          sendingAccount: {
            include: { domain: { select: { id: true } } },
          },
        },
      },
    },
  });
  if (!attempt) {
    throw new OutboundDeliveryError(
      "PERMANENT",
      "DELIVERY_ATTEMPT_NOT_FOUND",
    );
  }
  if (SENT_STATUSES.includes(attempt.status)) return;
  // Ended attempts are never sent again: an ambiguous one waits for review
  // and recovery (signed event plus a matching look-up), never a resend.
  if (["UNKNOWN_REQUIRES_REVIEW", "FAILED", "CANCELLED"].includes(attempt.status)) {
    throw new OutboundDeliveryError("PERMANENT", "DELIVERY_ATTEMPT_ENDED");
  }
  if (!attempt.message.sendingAccount) {
    throw new OutboundDeliveryError(
      "PERMANENT",
      "SENDING_ACCOUNT_NOT_FOUND",
    );
  }
  const sendingAccount = attempt.message.sendingAccount;
  if (attempt.provider !== input.sending.provider) {
    throw new OutboundDeliveryError("PERMANENT", "SENDING_PROVIDER_MISMATCH");
  }
  if (
    attempt.startedAt &&
    now.getTime() - attempt.startedAt.getTime() >=
      input.sending.idempotencyWindowMs
  ) {
    await updateIfOpen(attempt.id, {
      status: "UNKNOWN_REQUIRES_REVIEW",
      lastErrorCode: "IDEMPOTENCY_WINDOW_EXPIRED",
      completedAt: now,
    });
    throw new OutboundDeliveryError(
      "PERMANENT",
      "IDEMPOTENCY_WINDOW_EXPIRED",
    );
  }

  // Every try starts under the domain's lock, and only while the domain is
  // active and the attempt wasn't cancelled: an archive or delete cancels
  // what hasn't gone, and this sees it. A cancelled attempt is never
  // resumed, even after a restore.
  const started = await prisma.$transaction(async (transaction) => {
    await lockDomainShared(transaction, ctx, sendingAccount.domainId);
    const domain = await transaction.domain.findFirst({
      where: { id: sendingAccount.domainId },
      select: { lifecycle: true },
    });
    if (domain?.lifecycle !== "ACTIVE") {
      await transaction.deliveryAttempt.updateMany({
        where: { id: attempt.id, status: { in: OPEN_STATUSES } },
        data: { status: "CANCELLED", lastErrorCode: "DOMAIN_NOT_ACTIVE", completedAt: now },
      });
      return "ended" as const;
    }
    const updated = await transaction.deliveryAttempt.updateMany({
      where: { id: attempt.id, status: { in: OPEN_STATUSES } },
      data: {
        status: "SENDING",
        startedAt: attempt.startedAt ?? now,
        lastErrorCode: null,
      },
    });
    if (updated.count === 1) return "started" as const;
    // Another worker finished it since it was read: nothing left to do.
    const current = await transaction.deliveryAttempt.findFirst({
      where: { id: attempt.id },
      select: { status: true },
    });
    return current && SENT_STATUSES.includes(current.status) ? ("sent" as const) : ("ended" as const);
  });
  if (started === "sent") return;
  if (started === "ended") {
    throw new OutboundDeliveryError("PERMANENT", "DELIVERY_ATTEMPT_ENDED");
  }
  input.boundaryHooks?.afterReservationStarted?.();

  const htmlObject = attempt.message.storageObjects.find(
    (object) => object.kind === "HTML_BODY" && object.state === "AVAILABLE",
  );
  const html = htmlObject
    ? new TextDecoder().decode(
        await readMailObject({
          bucket: "bodies",
          key: htmlObject.objectKey,
        }),
      )
    : null;
  const headers =
    attempt.message.headers &&
    typeof attempt.message.headers === "object" &&
    !Array.isArray(attempt.message.headers)
      ? Object.fromEntries(
          Object.entries(attempt.message.headers).filter(
            (entry): entry is [string, string] =>
              typeof entry[1] === "string",
          ),
        )
      : undefined;

  // Attached files travel inside the email; recipients never get a link to
  // our storage. Each is read and checked against its frozen checksum.
  const attachments: FrozenOutboundMessage["attachments"] = [];
  for (const attachment of attempt.message.attachments) {
    const object = attempt.message.storageObjects.find(
      (candidate) =>
        candidate.attachmentId === attachment.id &&
        candidate.kind === "ATTACHMENT" &&
        candidate.state === "AVAILABLE",
    );
    if (!object) {
      await updateIfOpen(attempt.id, { status: "FAILED", lastErrorCode: "ATTACHMENT_MISSING", completedAt: now });
      throw new OutboundDeliveryError("PERMANENT", "ATTACHMENT_MISSING");
    }
    const bytes = await readMailObject({ bucket: "attachments", key: object.objectKey });
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    if (attachment.sha256 && sha256 !== attachment.sha256) {
      await updateIfOpen(attempt.id, {
        status: "FAILED",
        lastErrorCode: "ATTACHMENT_CHECKSUM_MISMATCH",
        completedAt: now,
      });
      throw new OutboundDeliveryError("PERMANENT", "ATTACHMENT_CHECKSUM_MISMATCH");
    }
    attachments.push({
      filename: attachment.filename,
      bytes,
      contentType:
        attachment.detectedContentType ?? attachment.declaredContentType ?? null,
    });
  }

  let providerMessageId: string;
  let sentStatus: DeliveryStatus | undefined;
  let deliveredMessageId: string | undefined;
  let recipientOutcomes: RecipientOutcome[] | undefined;
  try {
    ({ providerMessageId, status: sentStatus, deliveredMessageId, recipientOutcomes } = await input.sending.send(
      {
        from: attempt.message.fromName
          ? `${attempt.message.fromName} <${attempt.message.fromAddress}>`
          : attempt.message.fromAddress,
        to: recipients(attempt.message.recipients, "TO"),
        cc: recipients(attempt.message.recipients, "CC"),
        bcc: recipients(attempt.message.recipients, "BCC"),
        replyTo: recipients(attempt.message.recipients, "REPLY_TO"),
        subject: attempt.message.subject ?? "",
        text: attempt.message.textBody ?? null,
        html,
        headers: headers ?? {},
        attachments,
      },
      attempt.providerIdempotencyKey,
    ));
  } catch (error) {
    const failure =
      error instanceof ProviderSendError
        ? error
        : new ProviderSendError("AMBIGUOUS", "PROVIDER_OUTCOME_AMBIGUOUS");
    // Sending from this domain didn't work this time (the warnings count them).
    await recordUnhealthy({ kind: "domain_sending", subjectId: sendingAccount.domainId, code: failure.code }).catch(
      () => {},
    );
    if (failure.category === "AMBIGUOUS") {
      // Never resent automatically: the send may have landed.
      await updateIfOpen(attempt.id, {
        status: "UNKNOWN_REQUIRES_REVIEW",
        lastErrorCode: failure.code,
        completedAt: now,
      });
      throw new OutboundDeliveryError("PERMANENT", failure.code);
    }
    const permanent = failure.category === "PERMANENT";
    await updateIfOpen(attempt.id, {
      status: permanent ? "FAILED" : "SENDING",
      lastErrorCode: failure.code,
      completedAt: permanent ? now : null,
      // The provider refused before sending anything: this try never
      // started a send, so the next one is judged as if it hadn't happened
      // (it matters for a provider with no idempotency window).
      ...(failure.notSent ? { startedAt: attempt.startedAt } : {}),
    });
    throw new OutboundDeliveryError(failure.category, failure.code);
  }

  input.boundaryHooks?.afterProviderAccepted?.();
  await recordHealthy({ kind: "domain_sending", subjectId: sendingAccount.domainId }).catch(() => {});
  await prisma.$transaction(async (transaction) => {
    await lockDeliveryCorrelation(transaction, attempt.provider, providerMessageId);
    // Workers racing on one attempt get the same answer for the same key;
    // the first to commit records it, and the rest change nothing.
    const accepted = await transaction.deliveryAttempt.updateMany({
      where: { id: attempt.id, status: { in: OPEN_STATUSES } },
      data: {
        // A provider without delivery events reports the outcome in its
        // answer (Cloudflare); otherwise events decide later.
        status: sentStatus ?? "ACCEPTED",
        ...(sentStatus ? { providerEventType: "send.response", reconciledAt: now } : {}),
        providerMessageId,
        acceptedAt: now,
        completedAt: now,
        lastErrorCode: null,
      },
    });
    if (accepted.count !== 1) return;
    await transaction.message.update({
      where: { id: attempt.message.id },
      data: {
        providerMessageId,
        providerTimestamp: now,
        // The Message-ID recipients see, when the provider replaced ours
        // (Amazon SES), so their replies thread.
        ...(deliveredMessageId && deliveredMessageId !== attempt.message.rfcMessageId
          ? { deliveredRfcMessageId: deliveredMessageId }
          : {}),
      },
    });
    // A received copy that came in first joins the sent thread.
    if (deliveredMessageId && deliveredMessageId !== attempt.message.rfcMessageId) {
      await mergeSentCopyThreads(transaction, ctx, {
        messageId: attempt.message.id,
      });
    }
    // A provider that reports its Message-ID only after the send has left
    // its queue (Resend): the worker looks it up shortly.
    if (!deliveredMessageId && input.sending.reportsDeliveredMessageIdLater) {
      await stageDeliveredMessageIdLookUp(transaction, ctx, {
        deliveryAttemptId: attempt.id,
        now,
      });
    }
    // Recipients the provider said in its answer bounced or are blocked
    // (Cloudflare): no more mail to them.
    if (recipientOutcomes?.length) {
      await suppressFromOutcomes(transaction, ctx, {
        deliveryAttemptId: attempt.id,
        provider: attempt.provider as ProviderName,
        outcomes: recipientOutcomes,
      });
    }
    await reconcileStoredDeliveryEvents(transaction, ctx, {
      provider: attempt.provider,
      deliveryAttemptId: attempt.id,
      providerMessageId,
      now,
    });
    await appendAuditEvent(transaction, ctx, {
      action: "mail.send.accepted",
      targetType: "message",
      targetId: attempt.message.id,
      safeMetadata: {
        accountId: sendingAccount.id,
        provider: attempt.provider as ProviderName,
        providerMessageStored: true,
      },
    });
  });
  input.boundaryHooks?.afterAcceptanceCommitted?.();
}

/** The provider connection a delivery attempt sends through, if it has one. */
export async function attemptConnectionId(_ctx: RequestContext, deliveryAttemptId: string) {
  const attempt = await prisma.deliveryAttempt.findFirst({
    where: { id: deliveryAttemptId },
    select: { connectionId: true },
  });
  return attempt?.connectionId ?? null;
}
