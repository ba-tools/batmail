import { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { runAuditedMutation } from "@/platform/audit/infrastructure/audit-events";
import { enqueueOutboxEvent } from "@/platform/jobs/infrastructure/outbox-relay";
import type { ProviderName } from "@/platform/email-providers/capabilities";
import { lockDomainShared } from "@/modules/domains";

const RECEIPT_LEASE_MS = 5 * 60 * 1000;

export type InboundSource = "webhook" | "reconciliation";

export class InboundIngestionError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "InboundIngestionError";
  }
}

export interface ReceiptIdentity {
  domainId: string;
  connectionId: string;
  provider: ProviderName;
  providerMessageId: string;
  providerEventId?: string;
  payloadHash?: string;
  source: InboundSource;
}

export interface ReceiptClaim {
  status: "claimed" | "duplicate";
  receiptId: string;
  messageId: string | null;
}

export type WebhookReceiptResult =
  | { status: "queued"; receiptId: string }
  | { status: "duplicate"; receiptId: string }
  // The domain stopped (archived or deleted) before the notice could be accepted.
  | { status: "domain_removed" };

class DomainRemovedMeanwhile extends Error {}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

async function findReceipt(ctx: RequestContext, identity: ReceiptIdentity) {
  return prisma.inboundReceipt.findUnique({
    where: {
      provider_providerEmailId: {
        provider: identity.provider,
        providerEmailId: identity.providerMessageId,
      },
    },
    select: {
      id: true,
      providerEventId: true,
      payloadHash: true,
      status: true,
      leaseExpiresAt: true,
      messageId: true,
    },
  });
}

function assertSamePayload(
  receipt: { providerEventId: string | null; payloadHash: string | null },
  ctx: RequestContext, identity: ReceiptIdentity,
) {
  if (
    identity.providerEventId &&
    receipt.providerEventId === identity.providerEventId &&
    receipt.payloadHash &&
    identity.payloadHash &&
    receipt.payloadHash !== identity.payloadHash
  ) {
    throw new InboundIngestionError("REPLAY_PAYLOAD_MISMATCH");
  }
}

/**
 * The webhook's whole job: a content-free receipt and its job
 * in one transaction. A repeat of a known email re-queues it unless it is
 * already complete.
 */
export async function recordWebhookReceipt(
  ctx: RequestContext, identity: Omit<ReceiptIdentity, "source"> & { correlationId: string },
): Promise<WebhookReceiptResult> {
  try {
    const receipt = await runAuditedMutation(
      ctx, async (transaction) => {
        // Accepted only while the domain is live, and never across its
        // removal: a notice accepted here is delivered to the addresses as
        // they were now, even if they are retired before the worker runs.
        await lockDomainShared(transaction, ctx, identity.domainId);
        const live = await transaction.domain.count({
          where: { id: identity.domainId, lifecycle: "ACTIVE" },
        });
        if (live === 0) throw new DomainRemovedMeanwhile();
        const created = await transaction.inboundReceipt.create({
          data: {
            domainId: identity.domainId,
            connectionId: identity.connectionId,
            provider: identity.provider,
            providerEmailId: identity.providerMessageId,
            providerEventId: identity.providerEventId,
            payloadHash: identity.payloadHash,
            source: "webhook",
            status: "pending",
            attemptCount: 0,
          },
          select: { id: true },
        });
        await enqueueOutboxEvent(transaction, ctx, {
          topic: "mail",
          eventType: "mail.inbound_receipt.queued",
          aggregateType: "inbound_receipt",
          aggregateId: created.id,
          payload: { receiptId: created.id },
          idempotencyKey: `inbound-receipt:${created.id}`,
        });
        return created;
      },
      {
        action: "inbound_receipt.queue",
        targetType: "inbound_receipt",
        targetId: (created) => created.id,
        safeMetadata: {
          domainId: identity.domainId,
          provider: identity.provider,
        },
      },
    );
    return { status: "queued", receiptId: receipt.id };
  } catch (error) {
    if (error instanceof DomainRemovedMeanwhile) return { status: "domain_removed" };
    if (!isUniqueConstraintError(error)) throw error;
  }

  const receipt = await findReceipt(ctx, { ...identity, source: "webhook" });
  if (!receipt) {
    // Only the event-id constraint is left: one signed event ID was
    // presented for two different emails.
    throw new InboundIngestionError("PROVIDER_EVENT_CONFLICT");
  }
  assertSamePayload(receipt, ctx, { ...identity, source: "webhook" });

  if (receipt.status !== "completed" && receipt.status !== "discarded") {
    await enqueueOutboxEvent(prisma, ctx, {
      topic: "mail",
      eventType: "mail.inbound_receipt.queued",
      aggregateType: "inbound_receipt",
      aggregateId: receipt.id,
      payload: { receiptId: receipt.id },
      idempotencyKey: `inbound-receipt:${receipt.id}`,
    });
  }
  return { status: "duplicate", receiptId: receipt.id };
}

/** Takes the processing lease on a receipt, creating it for catch-up. */
export async function claimReceipt(ctx: RequestContext, identity: ReceiptIdentity): Promise<ReceiptClaim> {
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + RECEIPT_LEASE_MS);

  try {
    const receipt = await prisma.inboundReceipt.create({
      data: {
        domainId: identity.domainId,
        connectionId: identity.connectionId,
        provider: identity.provider,
        providerEmailId: identity.providerMessageId,
        providerEventId: identity.providerEventId,
        payloadHash: identity.payloadHash,
        source: identity.source,
        status: "processing",
        attemptCount: 1,
        leaseExpiresAt,
      },
      select: { id: true },
    });
    return { status: "claimed", receiptId: receipt.id, messageId: null };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
  }

  const receipt = await findReceipt(ctx, identity);
  if (!receipt) throw new InboundIngestionError("PROVIDER_EVENT_CONFLICT");
  assertSamePayload(receipt, ctx, identity);

  if (receipt.status === "completed") {
    return { status: "duplicate", receiptId: receipt.id, messageId: receipt.messageId };
  }
  // Its domain was archived or deleted, or it predates the domain: nothing more is done with it.
  if (receipt.status === "discarded") {
    return { status: "duplicate", receiptId: receipt.id, messageId: null };
  }

  const claimed = await prisma.inboundReceipt.updateMany({
    where: {
      id: receipt.id,
      OR: [
        { status: { in: ["pending", "failed", "unmatched"] } },
        { leaseExpiresAt: { lt: now } },
      ],
    },
    data: {
      status: "processing",
      providerEventId: receipt.providerEventId ?? identity.providerEventId,
      payloadHash: receipt.payloadHash ?? identity.payloadHash,
      attemptCount: { increment: 1 },
      lastAttemptAt: now,
      leaseExpiresAt,
      lastErrorCode: null,
    },
  });
  if (claimed.count !== 1) {
    throw new InboundIngestionError("INGESTION_ALREADY_PROCESSING");
  }
  return { status: "claimed", receiptId: receipt.id, messageId: receipt.messageId };
}

export async function failReceipt(
  receiptId: string,
  ctx: RequestContext,
  errorCode: string,
) {
  await prisma.inboundReceipt
    .updateMany({
      // A discarded receipt (its domain stopped, or before its boundary) stays discarded.
      where: { id: receiptId, status: { not: "discarded" } },
      data: { status: "failed", leaseExpiresAt: null, lastErrorCode: errorCode },
    })
    .catch(() => {});
}

/** A receipt as the worker needs it to process the email. */
export function findReceiptForProcessing(_ctx: RequestContext, receiptId: string) {
  return prisma.inboundReceipt.findFirst({
    where: { id: receiptId },
    select: {
      id: true,
      domainId: true,
      connectionId: true,
      provider: true,
      providerEmailId: true,
      providerEventId: true,
      payloadHash: true,
      source: true,
      status: true,
    },
  });
}
