import { prisma } from "@/platform/db/prisma";
import type { RequestContext } from "@/platform/context";
import {
  appendAuditEvent,
} from "@/platform/audit/infrastructure/audit-events";
import { normalizedSenderAddress } from "@/modules/mailbox";

export class TrustedSenderError extends Error {
  constructor(
    public readonly code: "MAILBOX_ITEM_NOT_FOUND" | "SENDER_NOT_TRUSTABLE",
  ) {
    super(code);
    this.name = "TrustedSenderError";
  }
}

/**
 * "Always load from this sender": trusts the sender of one received message
 * the caller can see. The address comes from the stored message, never from
 * the request, and the audit event carries no address.
 */
export async function trustSenderOfMessage(ctx: RequestContext, input: {
  messageId: string;
  accountId: string;
}): Promise<{ created: boolean }> {
  const item = await prisma.mailboxItem.findFirst({
    where: {
      messageId: input.messageId,
      accountId: input.accountId,
      purgedAt: null,
      message: { status: "READY" },
    },
    select: {
      message: { select: { direction: true, fromAddress: true } },
    },
  });
  if (!item) throw new TrustedSenderError("MAILBOX_ITEM_NOT_FOUND");
  const address =
    item.message.direction === "INBOUND"
      ? normalizedSenderAddress(item.message.fromAddress)
      : null;
  if (!address) throw new TrustedSenderError("SENDER_NOT_TRUSTABLE");

  try {
    return await prisma.$transaction(async (transaction) => {
    const existing = await transaction.trustedSender.findUnique({
      where: {
        address,
      },
      select: { id: true },
    });
    if (existing) return { created: false };
    const created = await transaction.trustedSender.create({
      data: { address },
      select: { id: true },
    });
    await appendAuditEvent(transaction, ctx, {
      action: "privacy.trusted_sender.add",
      targetType: "trusted_sender",
      targetId: created.id,
      safeMetadata: { accountId: input.accountId },
      recovery: { reversible: true },
    });
    return { created: true };
    });
  } catch (error) {
    // Another request trusted the same sender first.
    if (isUniqueViolation(error)) return { created: false };
    throw error;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2002"
  );
}

export async function listTrustedSenders(ctx: RequestContext) {
  return prisma.trustedSender.findMany({
    where: {  },
    orderBy: { address: "asc" },
    select: { id: true, address: true, createdAt: true },
  });
}

/** Settings → Privacy: stop loading remote content from a sender. */
export async function removeTrustedSender(ctx: RequestContext, input: {
  id: string;
}) {
  await prisma.$transaction(async (transaction) => {
    const removed = await transaction.trustedSender.deleteMany({
      where: { id: input.id },
    });
    if (removed.count !== 1) throw new TrustedSenderError("MAILBOX_ITEM_NOT_FOUND");
    await appendAuditEvent(transaction, ctx, {
      action: "privacy.trusted_sender.remove",
      targetType: "trusted_sender",
      targetId: input.id,
      recovery: { reversible: true },
    });
  });
}
