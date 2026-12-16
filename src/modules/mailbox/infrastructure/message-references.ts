import type { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";

/**
 * Serializes adding a mailbox to a message with purging its last one: a
 * recipient copy joining a message and a purge of that message's last
 * mailbox can't cross, so content is never deleted under a new reference.
 */
export async function lockMessageReferences(
  transaction: Pick<Prisma.TransactionClient, "$executeRaw">,
  ctx: RequestContext,
  messageId: string,
) {
  await transaction.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`message-references:${messageId}`}, 0))
  `;
}

/**
 * Starts deleting a message's content and stored files once no mailbox
 * holds it any more: the message becomes PURGE_PENDING, its
 * objects DELETE_PENDING, and the worker's purge job deletes them and
 * scrubs the content. Runs in the caller's transaction, after the caller
 * purged or removed its mailbox items. `force` purges a message no mailbox
 * ever held (a staged email of a deleted domain). Returns whether the
 * purge was requested.
 */
export async function requestPurgeIfUnreferenced(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext, input: {  messageId: string;  now: Date; force?: boolean },
) {
  // A recipient copy may be joining this message right now.
  await lockMessageReferences(transaction, ctx, input.messageId);
  if (!input.force) {
    const remaining = await transaction.mailboxItem.count({
      where: { messageId: input.messageId, purgedAt: null },
    });
    if (remaining !== 0) return false;
  }
  const marked = await transaction.message.updateMany({
    where: {
      id: input.messageId,
      status: { notIn: ["PURGE_PENDING", "PURGED"] },
    },
    data: { status: "PURGE_PENDING", purgeRequestedAt: input.now },
  });
  if (marked.count === 0) return false;
  // A sent message's words also live in the draft it was sent from.
  // Received mail has none.
  const message = await transaction.message.findFirst({
    where: { id: input.messageId },
    select: { direction: true },
  });
  if (message?.direction === "OUTBOUND") {
    const drafts = await transaction.draft.findMany({
      where: { queuedMessageId: input.messageId },
      select: { id: true },
    });
    await eraseComposerCopies(transaction, ctx, drafts.map((draft) => draft.id));
  }
  await transaction.storageObject.updateMany({
    where: {
      messageId: input.messageId,
      state: { notIn: ["DELETED", "DELETE_PENDING"] },
    },
    data: { state: "DELETE_PENDING", deleteRequestedAt: input.now },
  });
  await enqueueJob(transaction, ctx, {
    queue: "maintenance",
    type: "mail.purge_message_storage",
    payload: { messageId: input.messageId },
    idempotencyKey: `purge:${input.messageId}`,
    maxAttempts: 20,
  });
  return true;
}

/**
 * Erases what drafts hold of a message: their words, recipients and
 * file names. The rows stay for delivery and idempotency history; their
 * status is the caller's.
 */
export async function eraseComposerCopies(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  draftIds: string[],
) {
  if (draftIds.length === 0) return;
  await transaction.draftRecipient.deleteMany({ where: { draftId: { in: draftIds } } });
  await transaction.draftAttachment.updateMany({
    where: { draftId: { in: draftIds } },
    data: { filename: "attachment", declaredContentType: "application/octet-stream", detectedContentType: null },
  });
  await transaction.draft.updateMany({
    where: { id: { in: draftIds } },
    data: { subject: null, textBody: null, htmlBody: null, revision: { increment: 1 } },
  });
}
