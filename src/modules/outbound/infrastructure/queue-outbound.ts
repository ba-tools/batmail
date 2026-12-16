import crypto from "node:crypto";
import type { RequestContext } from "@/platform/context";
import { lockConnection } from "@/modules/providers";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import {
  configuredMailBucket,
  putMailObject,
} from "@/platform/storage/mail-objects";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import {
  findSuppressed,
  type SuppressedRecipient,
} from "@/modules/deliverability";

export class OutboundCommandError extends Error {
  constructor(
    public readonly code:
      | "SENDING_ACCOUNT_NOT_FOUND"
      | "IDEMPOTENCY_CONFLICT"
      | "PARENT_MESSAGE_NOT_FOUND"
      | "ATTACHMENTS_CHANGED"
      | "RECIPIENT_SUPPRESSED",
    /** The recipients on the suppression list, for a refusal that names them. */
    public readonly suppressed: SuppressedRecipient[] = [],
  ) {
    super(code);
    this.name = "OutboundCommandError";
  }
}

export interface QueueOutboundInput {
  accountId: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string[];
  subject: string;
  text?: string | null;
  html?: string | null;
  clientIdempotencyKey: string;
  parentMessageId?: string | null;
  threadId?: string | null;
  inReplyTo?: string | null;
  references?: string[];
  /** Checked composer files, frozen onto the message. */
  attachments?: OutboundAttachmentInput[];
  /**
   * Files already copied for this message alone (a forward's): written
   * by the caller under their own keys, checked clean.
   */
  copiedAttachments?: CopiedAttachmentInput[];
  /** The sender's name, in place of the address's own (a forward's). */
  fromName?: string | null;
  /** More headers the message goes out with (the forward chain). */
  extraHeaders?: Record<string, string>;
}

export interface CopiedAttachmentInput {
  /** The original's scan result: a copy is never better than its source. */
  scanStatus: "CLEAN" | "UNSCANNED";
  /** The original's risk reasons, when the rules have looked at it. */
  riskReasons: string[] | null;
  filename: string;
  declaredContentType: string | null;
  detectedContentType: string | null;
  sizeBytes: bigint;
  sha256: string;
  bucket: string;
  objectKey: string;
}

export interface OutboundAttachmentInput {
  draftAttachmentId: string;
  /** Not scanned when no scanner is configured. */
  scanStatus?: "CLEAN" | "UNSCANNED";
  filename: string;
  declaredContentType: string;
  detectedContentType: string | null;
  sizeBytes: bigint;
  sha256: string;
  bucket: string;
  objectKey: string;
}

export interface QueuedOutbound {
  messageId: string;
  deliveryAttemptId: string;
  status: string;
  idempotentReplay: boolean;
}

function requestHash(ctx: RequestContext, input: QueueOutboundInput, from: string) {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        from,
        to: input.to,
        cc: input.cc ?? [],
        bcc: input.bcc ?? [],
        replyTo: input.replyTo ?? [],
        subject: input.subject,
        text: input.text ?? null,
        html: input.html ?? null,
        threadId: input.threadId ?? null,
        inReplyTo: input.inReplyTo ?? null,
        references: input.references ?? [],
        // Earlier sends had no attachments; their hash stays the same.
        ...(input.attachments?.length || input.copiedAttachments?.length
          ? {
              attachments: [...(input.attachments ?? []), ...(input.copiedAttachments ?? [])].map(
                (attachment) => ({
                  filename: attachment.filename,
                  sha256: attachment.sha256,
                }),
              ),
            }
          : {}),
        ...(input.extraHeaders ? { extraHeaders: input.extraHeaders } : {}),
      }),
    )
    .digest("hex");
}

function recipientData(ctx: RequestContext, input: QueueOutboundInput) {
  return (
    [
      ["TO", input.to],
      ["CC", input.cc ?? []],
      ["BCC", input.bcc ?? []],
      ["REPLY_TO", input.replyTo ?? []],
    ] as const
  ).flatMap(([type, addresses]) =>
    addresses.map((address, ordinal) => ({
      type,
      address,
      normalizedAddress: address.trim().toLowerCase(),
      ordinal,
    })),
  );
}

export type ReservedOutbound = {
  messageId: string;
  deliveryAttemptId: string;
  status: string;
  /** The message was already reserved by an earlier request with the same key. */
  idempotentReplay: boolean;
  /** Still STAGING: its HTML and promotion to READY are not done yet. */
  needsCompletion: boolean;
};

/**
 * Reserves an outbound message inside the caller's transaction: checks the
 * sender and parent, replays an existing reservation for the same key, or
 * writes the message, recipients, frozen files, body manifest and delivery
 * attempt as STAGING. Nothing is sent and nothing becomes visible here;
 * `completeOutboundQueue` does that. Because it runs in the caller's
 * transaction, a draft can be claimed and reserved atomically.
 */
export async function reserveOutboundMessage(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext, input: QueueOutboundInput,
): Promise<ReservedOutbound> {
  const account = await transaction.account.findFirst({
    where: {
      id: input.accountId,
      isActive: true,
      archivedAt: null,
      domain: {
        // An archived or deleted domain never sends.
        lifecycle: "ACTIVE",
        sendingEnabled: true,
        sendingConnection: { status: "ACTIVE" },
      },
    },
    select: {
      id: true,
      emailAddress: true,
      displayName: true,
      domain: {
        select: {
          id: true,
          name: true,
          sendingConnection: { select: { id: true, provider: true } },
        },
      },
    },
  });
  let sendingConnection = account?.domain.sendingConnection;
  if (!account || !sendingConnection) {
    throw new OutboundCommandError("SENDING_ACCOUNT_NOT_FOUND");
  }
  // A switch of the domain's sender waits for this reservation, and this
  // reservation sees a switch that committed first: under the
  // sender's lock, re-read who sends for the domain now.
  await lockConnection(transaction, sendingConnection.id);
  const now = await transaction.domain.findFirst({
    where: {
      id: account.domain.id,
      lifecycle: "ACTIVE",
      sendingEnabled: true,
      sendingConnection: { status: "ACTIVE" },
    },
    select: { sendingConnection: { select: { id: true, provider: true } } },
  });
  if (!now?.sendingConnection) throw new OutboundCommandError("SENDING_ACCOUNT_NOT_FOUND");
  if (now.sendingConnection.id !== sendingConnection.id) {
    await lockConnection(transaction, now.sendingConnection.id);
    sendingConnection = now.sendingConnection;
  }

  if (input.parentMessageId) {
    const parent = await transaction.message.findFirst({
      where: {
        id: input.parentMessageId,
        status: "READY",
      },
      select: { id: true },
    });
    if (!parent) throw new OutboundCommandError("PARENT_MESSAGE_NOT_FOUND");
  }

  const fromName = input.fromName !== undefined ? input.fromName : account.displayName;
  const from = fromName ? `${fromName} <${account.emailAddress}>` : account.emailAddress;
  const frozenHash = requestHash(ctx, input, from);
  const existing = await transaction.message.findFirst({
    where: {
      clientIdempotencyKey: input.clientIdempotencyKey,
    },
    include: {
      deliveryAttempts: {
        orderBy: { attemptNumber: "asc" },
        take: 1,
      },
    },
  });
  if (existing) {
    const attempt = existing.deliveryAttempts[0];
    if (!attempt || attempt.requestHash !== frozenHash) {
      throw new OutboundCommandError("IDEMPOTENCY_CONFLICT");
    }
    return {
      messageId: existing.id,
      deliveryAttemptId: attempt.id,
      status: attempt.status,
      idempotentReplay: true,
      needsCompletion: existing.status === "STAGING",
    };
  }

  // No new mail to an address that bounced for good or complained;
  // the refusal names them so the writer can take them out.
  const suppressed = await findSuppressed(transaction, ctx, [
    ...input.to,
    ...(input.cc ?? []),
    ...(input.bcc ?? []),
  ]);
  if (suppressed.length > 0) throw new OutboundCommandError("RECIPIENT_SUPPRESSED", suppressed);

  const messageId = crypto.randomUUID();
  const threadId = input.threadId ?? crypto.randomUUID();
  const deliveryAttemptId = crypto.randomUUID();
  const rfcMessageId = `<${messageId}@${account.domain.name}>`;
  const providerIdempotencyKey = `batmail-${deliveryAttemptId}`;
      if (!input.threadId) {
        await transaction.thread.create({
          data: { id: threadId },
        });
      }
      await transaction.message.create({
      data: {
        id: messageId,
        threadId,
        sendingAccountId: account.id,
        clientIdempotencyKey: input.clientIdempotencyKey,
        direction: "OUTBOUND",
        status: "STAGING",
        provider: sendingConnection.provider,
        rfcMessageId,
        inReplyTo: input.inReplyTo ?? null,
        references: input.references ?? [],
        fromAddress: account.emailAddress,
        fromName,
        subject: input.subject,
        textBody: input.text ?? null,
        headers: {
          ...input.extraHeaders,
          "Message-ID": rfcMessageId,
          ...(input.inReplyTo ? { "In-Reply-To": input.inReplyTo } : {}),
          ...(input.references?.length
            ? { References: input.references.join(" ") }
            : {}),
        },
      },
      });
      await transaction.messageRecipient.createMany({
        data: recipientData(ctx, input).map((recipient) => ({
          ...recipient,
          messageId,
        })),
      });
      for (const attachment of input.attachments ?? []) {
        // Freeze each checked file onto the message. The draft row moves to
        // SENT in the same transaction, so it can't be removed or sent twice.
        const frozen = await transaction.draftAttachment.updateMany({
          where: {
            id: attachment.draftAttachmentId,
            state: "READY",
            sha256: attachment.sha256,
          },
          data: { state: "SENT" },
        });
        if (frozen.count !== 1) {
          throw new OutboundCommandError("ATTACHMENTS_CHANGED");
        }
        const messageAttachment = await transaction.messageAttachment.create({
          data: {
            messageId,
            filename: attachment.filename,
            declaredContentType: attachment.declaredContentType,
            detectedContentType: attachment.detectedContentType,
            disposition: "ATTACHMENT",
            sizeBytes: attachment.sizeBytes,
            sha256: attachment.sha256,
            // The risk rules look at its bytes later (the worker's sweep).
            scanStatus: attachment.scanStatus ?? "CLEAN",
            scannedAt: new Date(),
          },
          select: { id: true },
        });
        await transaction.storageObject.create({
          data: {
            messageId,
            attachmentId: messageAttachment.id,
            kind: "ATTACHMENT",
            bucket: attachment.bucket,
            objectKey: attachment.objectKey,
            state: "AVAILABLE",
            sha256: attachment.sha256,
            sizeBytes: attachment.sizeBytes,
            availableAt: new Date(),
          },
        });
      }
      for (const attachment of input.copiedAttachments ?? []) {
        const messageAttachment = await transaction.messageAttachment.create({
          data: {
            messageId,
            filename: attachment.filename,
            declaredContentType: attachment.declaredContentType,
            detectedContentType: attachment.detectedContentType,
            disposition: "ATTACHMENT",
            sizeBytes: attachment.sizeBytes,
            sha256: attachment.sha256,
            scanStatus: attachment.scanStatus,
            scannedAt: new Date(),
            ...(attachment.riskReasons
              ? { riskReasons: attachment.riskReasons, riskCheckedAt: new Date() }
              : {}),
          },
          select: { id: true },
        });
        await transaction.storageObject.create({
          data: {
            messageId,
            attachmentId: messageAttachment.id,
            kind: "ATTACHMENT",
            bucket: attachment.bucket,
            objectKey: attachment.objectKey,
            state: "AVAILABLE",
            sha256: attachment.sha256,
            sizeBytes: attachment.sizeBytes,
            availableAt: new Date(),
          },
        });
      }
      if (input.html) {
        await transaction.storageObject.create({
          data: {
            messageId,
            kind: "HTML_BODY",
            bucket: configuredMailBucket("bodies"),
            objectKey: `messages/${messageId}/body.html`,
          },
        });
      }
      await transaction.deliveryAttempt.create({
        data: {
          id: deliveryAttemptId,
          messageId,
          attemptNumber: 1,
          status: "QUEUED",
          // Frozen with the domain's sending connection: later sends,
          // look-ups and recovery go through it even if the domain moves.
          provider: sendingConnection.provider,
          connectionId: sendingConnection.id,
          providerIdempotencyKey,
          requestHash: frozenHash,
        },
      });
  return {
    messageId,
    deliveryAttemptId,
    status: "QUEUED",
    idempotentReplay: false,
    needsCompletion: true,
  };
}

/**
 * Finishes a reserved message: stores its HTML body and, in one transaction,
 * makes it READY, files it in Sent, stages the send job and audits. Safe to
 * run more than once: only the call that promotes it from STAGING does the
 * rest.
 */
export async function completeOutboundQueue(ctx: RequestContext, input: {
  messageId: string;
  deliveryAttemptId: string;
  accountId: string;
  html: string | null;
}) {
  if (input.html) {
    const objects = await prisma.storageObject.findMany({
      where: { messageId: input.messageId },
    });
    const body = objects.find((object) => object.kind === "HTML_BODY");
    if (body && body.state !== "AVAILABLE") {
      await persistHtml(input.messageId, objects, input.html);
    }
  }
  await finalizeQueue(
    ctx,
    { accountId: input.accountId },
    input.messageId,
    input.deliveryAttemptId,
  );
}

export async function queueOutboundMessage(
  ctx: RequestContext, input: QueueOutboundInput,
): Promise<QueuedOutbound> {
  let reserved: ReservedOutbound;
  try {
    reserved = await prisma.$transaction((transaction) =>
      reserveOutboundMessage(transaction, ctx, input),
    );
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return queueOutboundMessage(ctx, input);
    }
    throw error;
  }
  if (reserved.needsCompletion) {
    await completeOutboundQueue(ctx, {
      messageId: reserved.messageId,
      deliveryAttemptId: reserved.deliveryAttemptId,
      accountId: input.accountId,
      html: input.html ?? null,
    });
  }
  return {
    messageId: reserved.messageId,
    deliveryAttemptId: reserved.deliveryAttemptId,
    status: reserved.status,
    idempotentReplay: reserved.idempotentReplay,
  };
}

async function persistHtml(
  messageId: string,
  objects: Array<{ id: string; kind: string; objectKey: string }>,
  html: string,
) {
  const object = objects.find((candidate) => candidate.kind === "HTML_BODY");
  if (!object) throw new Error("OUTBOUND_HTML_MANIFEST_MISSING");
  const bytes = new TextEncoder().encode(html);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  await putMailObject({
    bucket: "bodies",
    key: object.objectKey,
    bytes,
    contentType: "text/html; charset=utf-8",
  });
  await prisma.storageObject.update({
    where: { id: object.id },
    data: {
      state: "AVAILABLE",
      sha256,
      sizeBytes: BigInt(bytes.byteLength),
      availableAt: new Date(),
      lastErrorCode: null,
    },
  });
  return messageId;
}

async function finalizeQueue(
  ctx: RequestContext,
  input: Pick<QueueOutboundInput, "accountId">,
  messageId: string,
  deliveryAttemptId: string,
) {
  await prisma.$transaction(async (transaction) => {
    const promoted = await transaction.message.updateMany({
      where: {
        id: messageId,
        status: "STAGING",
      },
      data: { status: "READY", readyAt: new Date() },
    });
    // Already done by an earlier call (the web or the backstop job).
    if (promoted.count === 0) return;
    await transaction.mailboxItem.createMany({
      data: [
        {
          messageId,
          accountId: input.accountId,
          folder: "SENT",
          isRead: true,
        },
      ],
      skipDuplicates: true,
    });
    await enqueueJob(transaction, ctx, {
      queue: "outbound",
      type: "mail.send_message",
      payload: { deliveryAttemptId },
      idempotencyKey: `send:${deliveryAttemptId}`,
      maxAttempts: 20,
    });
    await appendAuditEvent(transaction, ctx, {
      action: "mail.send.queue",
      targetType: "message",
      targetId: messageId,
      safeMetadata: {
        accountId: input.accountId,
        idempotencyKeyPresent: true,
      },
      recovery: { reversible: true },
    });
  });
}
