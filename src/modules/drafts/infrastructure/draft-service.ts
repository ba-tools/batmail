import { ACTIVE_MAILBOX_ACCOUNT } from "@/modules/domains";
import type { RequestContext } from "@/platform/context";
import crypto from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import { lockDomainShared } from "@/modules/domains";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import {
  nestedDraftRecipientRows,
  type DraftRecipientInput,
} from "@/modules/drafts/domain/draft-recipients";
import {
  completeOutboundQueue,
  reserveOutboundMessage,
  type QueueOutboundInput,
} from "@/modules/outbound";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import {
  copyForwardedAttachments,
  deleteForwardedCopies,
  listDraftAttachments,
  recordForwardedAttachments,
  type ForwardedFile,
} from "@/modules/drafts/infrastructure/draft-attachments";
import { replyBodyHtml, replyRecipients, replySubject } from "@/modules/drafts/domain/reply-content";
import {
  composedHtmlToText,
  sanitizeComposedHtml,
  withSignature,
} from "@/modules/mail-content";

/**
 * A draft's body as stored: sanitized HTML from the composer, with the
 * plain-text alternative derived from it on the server. Plain text alone (an
 * API draft) stays plain text.
 */
function storedBody(input: { html?: string | null; text?: string | null }) {
  if (input.html !== undefined && input.html !== null) {
    const html = sanitizeComposedHtml(input.html);
    return { htmlBody: html, textBody: composedHtmlToText(html) };
  }
  return { htmlBody: null, textBody: input.text ?? null };
}

export class DraftError extends Error {
  constructor(
    public readonly code:
      | "DRAFT_NOT_FOUND"
      | "DRAFT_REVISION_CONFLICT"
      | "PARENT_MESSAGE_NOT_FOUND"
      | "ATTACHMENTS_NOT_READY",
  ) {
    super(code);
    this.name = "DraftError";
  }
}

export type DraftMode = "new" | "reply" | "replyAll" | "forward";

export type { DraftRecipientInput } from "@/modules/drafts/domain/draft-recipients";

/** The drafts still being written, newest first; an archived mailbox's drafts are history. */
export function listActiveDrafts(_ctx: RequestContext) {
  return prisma.draft.findMany({
    where: { status: "ACTIVE", account: ACTIVE_MAILBOX_ACCOUNT },
    orderBy: { updatedAt: "desc" },
    select: {
      id: true,
      accountId: true,
      subject: true,
      revision: true,
      status: true,
      textBody: true,
      lastAcknowledgedAt: true,
      updatedAt: true,
      account: { select: { emailAddress: true, displayName: true } },
      recipients: {
        select: { type: true, address: true, ordinal: true },
        orderBy: [{ type: "asc" }, { ordinal: "asc" }],
      },
    },
  });
}

export async function createDraft(ctx: RequestContext, input: {
  accountId: string;
  mode?: DraftMode;
  parentMessageId?: string | null;
  clientIdempotencyKey?: string | null;
  subject?: string;
  text?: string;
  html?: string;
  recipients?: DraftRecipientInput[];
  /** The reader's time zone, for the date a reply or forward quotes. */
  timeZone?: string | null;
}) {
  if (input.clientIdempotencyKey) {
    const existing = await prisma.draft.findFirst({
      where: {
        clientIdempotencyKey: input.clientIdempotencyKey,
      },
      include: {
        recipients: { orderBy: [{ type: "asc" }, { ordinal: "asc" }] },
      },
    });
    if (existing) return existing;
  }
  const account = await prisma.account.findFirst({
    where: {
      id: input.accountId,
      isActive: true,
      deletedAt: null,
      ...ACTIVE_MAILBOX_ACCOUNT,
    },
    select: { id: true, emailAddress: true, domainId: true },
  });
  if (!account) throw new DraftError("DRAFT_NOT_FOUND");

  const mode = input.mode ?? "new";
  const parent = input.parentMessageId
    ? await prisma.message.findFirst({
        where: {
          id: input.parentMessageId,
          status: "READY",
        },
        include: { recipients: { orderBy: [{ type: "asc" }, { ordinal: "asc" }] } },
      })
    : null;
  if (input.parentMessageId && !parent) {
    throw new DraftError("PARENT_MESSAGE_NOT_FOUND");
  }

  let subject = "";
  let recipients: DraftRecipientInput[] = [];
  let quotedHtml: string | null = null;
  if (parent && mode !== "new") {
    subject = replySubject(parent.subject, mode);
    recipients = replyRecipients(parent, mode, account.emailAddress);
    // The original goes in only when the caller gave no body of its own.
    if (input.html === undefined && input.text === undefined) {
      quotedHtml = replyBodyHtml(
        {
          ...parent,
          sentAt: parent.providerTimestamp ?? parent.createdAt,
        },
        mode,
        input.timeZone,
      );
    }
  }

  const draftId = crypto.randomUUID();
  // A forward carries the original's files, copied inside storage first;
  // a refused or failed create removes the copies again.
  let forwarded: { files: ForwardedFile[]; skipped: number } = { files: [], skipped: 0 };
  if (parent && mode === "forward") {
    forwarded = await copyForwardedAttachments(ctx, { draftId, messageId: parent.id });
  }

  const initialRecipients = input.recipients ?? recipients;
  const body =
    quotedHtml !== null ? storedBody({ html: quotedHtml }) : storedBody(input);
  try {
    return await prisma.$transaction(async (transaction) => {
      // A removal of the sender's domain can't commit across this: it
      // holds the domain's lock exclusively and deletes its drafts, so
      // check the sender again under it.
      await lockDomainShared(transaction, ctx, account.domainId);
      const live = await transaction.account.count({
        where: {
          id: account.id,
          isActive: true,
          deletedAt: null,
          domain: { lifecycle: "ACTIVE" },
        },
      });
      if (live === 0) throw new DraftError("DRAFT_NOT_FOUND");
      const draft = await transaction.draft.create({
        data: {
          id: draftId,
          accountId: account.id,
          threadId: parent?.threadId,
          parentMessageId: parent?.id,
          clientIdempotencyKey: input.clientIdempotencyKey ?? null,
          subject: input.subject ?? subject,
          ...body,
          ...(initialRecipients.length > 0
            ? {
                recipients: {
                  createMany: {
                    data: nestedDraftRecipientRows(initialRecipients),
                  },
                },
              }
            : {}),
        },
        include: { recipients: true },
      });
      await recordForwardedAttachments(transaction, ctx, { draftId, files: forwarded.files });
      {
        await appendAuditEvent(transaction, ctx, {
          action: "mail.draft.create",
          targetType: "draft",
          targetId: draft.id,
          safeMetadata: {
            idempotencyKeyPresent: Boolean(input.clientIdempotencyKey),
          },
          recovery: { reversible: true },
        });
      }
      return { ...draft, forwardSkipped: forwarded.skipped };
    });
  } catch (error) {
    // Nothing recorded the copies: the transaction rolled back.
    const recorded = await prisma.draft
      .count({ where: { id: draftId } })
      .catch(() => 1);
    if (recorded === 0) await deleteForwardedCopies(forwarded.files);
    if (
      input.clientIdempotencyKey &&
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      const existing = await prisma.draft.findFirst({
        where: {
          clientIdempotencyKey: input.clientIdempotencyKey,
        },
        include: {
          recipients: {
            orderBy: [{ type: "asc" }, { ordinal: "asc" }],
          },
        },
      });
      if (existing) return existing;
    }
    throw error;
  }
}

export async function getDraft(ctx: RequestContext, draftId: string) {
  const draft = await prisma.draft.findFirst({
    where: { id: draftId },
    include: { recipients: { orderBy: [{ type: "asc" }, { ordinal: "asc" }] } },
  });
  if (!draft) throw new DraftError("DRAFT_NOT_FOUND");
  return draft;
}

/** The draft with its attached files, for the composer. */
export async function getDraftForComposer(ctx: RequestContext, draftId: string) {
  const draft = await getDraft(ctx, draftId);
  return { ...draft, attachments: await listDraftAttachments(ctx, draftId) };
}

/**
 * Discards a draft: it leaves the Drafts list, and its files are removed.
 * Drafts are unsent work, not mail, so this is not a Trash move.
 */
export async function discardDraft(ctx: RequestContext, input: {
  draftId: string;
}) {
  await prisma.$transaction(async (transaction) => {
    const discarded = await transaction.draft.updateMany({
      // An archived mailbox's drafts are history.
      where: { id: input.draftId, status: "ACTIVE", account: ACTIVE_MAILBOX_ACCOUNT },
      data: { status: "DISCARDED", revision: { increment: 1 } },
    });
    if (discarded.count !== 1) throw new DraftError("DRAFT_NOT_FOUND");
    const files = await transaction.draftAttachment.findMany({
      where: {
        draftId: input.draftId,
        state: { in: ["CHECKING", "READY", "REJECTED"] },
      },
      select: { id: true },
    });
    await transaction.draftAttachment.updateMany({
      where: { id: { in: files.map((file) => file.id) } },
      data: { state: "DETACHED" },
    });
    for (const file of files) {
      await enqueueJob(transaction, ctx, {
        queue: "maintenance",
        type: "mail.delete_draft_attachment_object",
        payload: { attachmentId: file.id },
        idempotencyKey: `delete-draft-attachment:${file.id}`,
        maxAttempts: 20,
      });
    }
    await appendAuditEvent(transaction, ctx, {
      action: "mail.draft.discard",
      targetType: "draft",
      targetId: input.draftId,
      safeMetadata: { attachmentCount: files.length },
      recovery: { reversible: false },
    });
  });
}

export async function saveDraft(ctx: RequestContext, input: {
  draftId: string;
  expectedRevision: number;
  accountId: string;
  subject: string;
  /** Ignored when `html` is given: the server derives the text. */
  text?: string;
  html?: string;
  includeSignature?: boolean;
  recipients: DraftRecipientInput[];
}) {
  const body = storedBody(input);
  return prisma.$transaction(async (transaction) => {
    // Written only from and to a mailbox in use.
    const sender = await transaction.account.count({
      where: { id: input.accountId, ...ACTIVE_MAILBOX_ACCOUNT },
    });
    if (sender === 0) throw new DraftError("DRAFT_NOT_FOUND");
    const saved = await transaction.draft.updateMany({
      where: {
        id: input.draftId,
        status: "ACTIVE",
        revision: input.expectedRevision,
        account: ACTIVE_MAILBOX_ACCOUNT,
      },
      data: {
        accountId: input.accountId,
        subject: input.subject,
        ...body,
        ...(input.includeSignature !== undefined ? { includeSignature: input.includeSignature } : {}),
        revision: { increment: 1 },
        lastAcknowledgedAt: new Date(),
      },
    });
    if (saved.count !== 1) {
      throw new DraftError("DRAFT_REVISION_CONFLICT");
    }
    await transaction.draftRecipient.deleteMany({
      where: { draftId: input.draftId },
    });
    if (input.recipients.length > 0) {
      await transaction.draftRecipient.createMany({
        data: input.recipients.map((recipient, ordinal) => ({
          ...recipient,
          draftId: input.draftId,
          normalizedAddress: recipient.address.trim().toLowerCase(),
          ordinal,
        })),
      });
    }
    return transaction.draft.findUniqueOrThrow({
      where: { id: input.draftId },
      include: { recipients: true },
    });
  });
}

type DraftForSend = Awaited<ReturnType<typeof getDraft>>;

/** The outbound request a draft makes, frozen with its checked files. */
async function outboundInputFor(
  database: Prisma.TransactionClient,
  draft: DraftForSend,
  ctx: RequestContext,
): Promise<QueueOutboundInput> {
  const attachments = await database.draftAttachment.findMany({
    where: {
      draftId: draft.id,
      state: { in: ["READY", "SENT"] },
    },
    orderBy: { createdAt: "asc" },
  });
  const parent = draft.parentMessageId
    ? await database.message.findFirst({
        where: { id: draft.parentMessageId },
        select: { rfcMessageId: true, deliveredRfcMessageId: true, references: true, threadId: true },
      })
    : null;
  // Replying to mail sent through a provider that replaced our Message-ID
  // (Amazon SES): recipients only know the delivered one.
  const parentMessageId = parent?.deliveredRfcMessageId ?? parent?.rfcMessageId ?? null;
  const references = parent
    ? [
        ...new Set(
          [...parent.references, parent.rfcMessageId, parent.deliveredRfcMessageId].filter(Boolean),
        ),
      ]
    : [];
  const of = (type: string) =>
    draft.recipients.filter((recipient) => recipient.type === type).map((recipient) => recipient.address);
  return {
    accountId: draft.accountId,
    to: of("TO"),
    cc: of("CC"),
    bcc: of("BCC"),
    replyTo: of("REPLY_TO"),
    subject: draft.subject ?? "",
    text: draft.textBody,
    html: draft.htmlBody,
    clientIdempotencyKey: `draft:${draft.id}:revision:${draft.revision}`,
    parentMessageId: draft.parentMessageId,
    threadId: parent?.threadId ?? draft.threadId,
    inReplyTo: parentMessageId,
    references: references as string[],
    attachments: attachments.map((attachment) => ({
      draftAttachmentId: attachment.id,
      scanStatus: attachment.scanStatus === "UNSCANNED" ? ("UNSCANNED" as const) : ("CLEAN" as const),
      filename: attachment.filename,
      declaredContentType: attachment.declaredContentType,
      detectedContentType: attachment.detectedContentType,
      sizeBytes: attachment.sizeBytes,
      sha256: attachment.sha256,
      bucket: attachment.bucket,
      objectKey: attachment.objectKey,
    })),
  };
}

/**
 * Finishes a claimed draft's message (its HTML body, READY, Sent, the send
 * job). Idempotent; the web runs it straight away and a worker job is the
 * backstop if the web stops first.
 */
export async function completeDraftSend(ctx: RequestContext, input: {
  draftId: string;
}) {
  const draft = await prisma.draft.findFirst({
    where: { id: input.draftId, status: "QUEUED" },
    select: { accountId: true, htmlBody: true, queuedMessageId: true },
  });
  if (!draft?.queuedMessageId) return { completed: false };
  const attempt = await prisma.deliveryAttempt.findFirst({
    where: { messageId: draft.queuedMessageId },
    orderBy: { attemptNumber: "asc" },
    select: { id: true },
  });
  if (!attempt) return { completed: false };
  await completeOutboundQueue(ctx, {
    messageId: draft.queuedMessageId,
    deliveryAttemptId: attempt.id,
    accountId: draft.accountId,
    html: draft.htmlBody,
  });
  return { completed: true };
}

/**
 * Sends a draft. One transaction, under the draft's row lock:
 * the draft must be at the revision the composer saw and every file must have
 * passed its check; then its message is reserved from the frozen draft, the
 * draft becomes QUEUED and linked to it, and a backstop job is staged. A
 * refusal (no sending address, missing parent) rolls all of it back, so the
 * draft stays editable and nothing is reserved. A claimed draft therefore
 * always has its message; retries replay it, and the backstop job finishes it
 * if the web stops first.
 */
export async function queueDraft(ctx: RequestContext, input: {
  draftId: string;
  expectedRevision?: number;
}) {
  const draft = await getDraft(ctx, input.draftId);
  if (draft.status === "QUEUED" && draft.queuedMessageId) {
    await completeDraftSend(ctx, { ...input, draftId: draft.id }).catch(() => undefined);
    return { messageId: draft.queuedMessageId, idempotentReplay: true };
  }
  if (draft.status !== "ACTIVE" && draft.status !== "QUEUED") {
    throw new DraftError("DRAFT_NOT_FOUND");
  }

  const reserved = await prisma.$transaction(async (transaction) => {
    const locked = await transaction.$queryRaw<
      Array<{ revision: number; status: string; queued_message_id: string | null }>
    >`
      SELECT revision, status, queued_message_id FROM drafts
      WHERE id = ${draft.id}::uuid
      FOR UPDATE`;
    const row = locked[0];
    if (!row) throw new DraftError("DRAFT_NOT_FOUND");
    if (row.status === "QUEUED" && row.queued_message_id) {
      return { messageId: row.queued_message_id, idempotentReplay: true };
    }
    // A draft left QUEUED without a message by an earlier version of this
    // code has nothing reserved: it is reserved now, under the lock.
    if (row.status !== "ACTIVE" && row.status !== "QUEUED") {
      throw new DraftError("DRAFT_NOT_FOUND");
    }
    if (
      row.revision !== draft.revision ||
      (input.expectedRevision !== undefined && input.expectedRevision !== row.revision)
    ) {
      throw new DraftError("DRAFT_REVISION_CONFLICT");
    }
    const waiting = await transaction.draftAttachment.count({
      where: {
        draftId: draft.id,
        state: { in: ["CHECKING", "REJECTED"] },
      },
    });
    if (waiting > 0) throw new DraftError("ATTACHMENTS_NOT_READY");

    // The body as sent, frozen into the draft: the signature of the address
    // it goes from. Completion reads the same HTML from the draft.
    const sender = await transaction.account.findFirst({
      where: { id: draft.accountId },
      select: { signatureHtml: true },
    });
    const sent = sentBody(draft, draft.includeSignature ? sender?.signatureHtml : null);
    const outbound = await outboundInputFor(transaction, { ...draft, ...sent }, ctx);
    const message = await reserveOutboundMessage(transaction, ctx, outbound);
    await transaction.draft.update({
      where: { id: draft.id },
      data: { status: "QUEUED", queuedMessageId: message.messageId, ...sent },
    });
    await enqueueJob(transaction, ctx, {
      queue: "outbound",
      type: "mail.complete_draft_send",
      payload: { draftId: draft.id },
      idempotencyKey: `complete-draft-send:${draft.id}`,
      maxAttempts: 20,
    });
    await appendAuditEvent(transaction, ctx, {
      action: "mail.draft.queue",
      targetType: "draft",
      targetId: draft.id,
      safeMetadata: {
        idempotencyKeyPresent: true,
        attachmentCount: outbound.attachments?.length ?? 0,
      },
      recovery: { reversible: false },
    });
    return { messageId: message.messageId, idempotentReplay: message.idempotentReplay };
  });

  // The reservation is durable; finishing it here is the fast path, and the
  // backstop job covers a failure.
  await completeDraftSend(ctx, { ...input, draftId: draft.id }).catch(() => undefined);
  return reserved;
}

/** A draft's body with the signature added, in each form the draft has. */
export function sentBody(
  draft: { htmlBody: string | null; textBody: string | null },
  signatureHtml: string | null | undefined,
) {
  if (draft.htmlBody !== null) {
    const signed = withSignature({ html: draft.htmlBody, text: draft.textBody ?? "" }, signatureHtml);
    return { htmlBody: signed.html, textBody: signed.text };
  }
  if (!draft.textBody && !signatureHtml) return { htmlBody: null, textBody: draft.textBody };
  const signed = withSignature({ html: "", text: draft.textBody ?? "" }, signatureHtml);
  return { htmlBody: null, textBody: signed.text.replace(/^\n+/, "") };
}

export function draftCorrelationId() {
  return crypto.randomUUID();
}
