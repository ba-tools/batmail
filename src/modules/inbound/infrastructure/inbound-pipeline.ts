import crypto from "node:crypto";
import type { RequestContext } from "@/platform/context";
import { getInstallId } from "@/platform/config/install";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import { configuredMailBucket, deleteMailObject, putMailObject } from "@/platform/storage/mail-objects";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import { lockDomainShared } from "@/modules/domains";
import { DELIVERING, receivedBeforeBoundary } from "@/modules/domains";
import {
  lockMessageReferences,
  requestPurgeIfUnreferenced,
} from "@/modules/mailbox";
import {
  createConfiguredAttachmentScanner,
  detectContentType,
  type AttachmentScanner,
} from "@/modules/attachments";
import { recordedAuthentication } from "@/modules/inbound/domain/authentication-results";
import { assessAttachmentRisk } from "@/modules/attachments";
import {
  assessInboundEmail,
  classifyDeliveries,
  type ClassifiedDelivery,
} from "@/modules/spam";
import type { MessageAssessment } from "@/modules/spam";
import {
  claimReceipt,
  failReceipt,
  InboundIngestionError,
  type ReceiptIdentity,
} from "@/modules/inbound/infrastructure/inbound-receipts";
import { normalizeMailboxAddress, splitMailbox } from "@/modules/inbound/domain/inbound-normalization";
import {
  displayHtml,
  parseRawEmail,
  RawEmailError,
  type ParsedInboundEmail,
} from "@/modules/inbound/domain/raw-email";
import type {
  InboundNotice,
  RawInboundEmail,
  ReceivingProvider,
} from "@/platform/email-providers/capabilities";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import { loadRoutingConfig } from "@/modules/routing";
import {
  forwardBlock,
  forwardChain,
  planRouting,
  type Forward,
  type RoutingPlan,
} from "@/modules/routing";

/** No provider's email is bigger than this, whatever it claims. */
export const MAX_RAW_EMAIL_BYTES = 50 * 1024 * 1024;

export interface IngestInput extends ReceiptIdentity {
  notice: InboundNotice;
  receiving: ReceivingProvider;
  scanner?: AttachmentScanner;
  correlationId?: string;
  /** Test seam: runs after every object is stored, before the commit. */
  boundaryHooks?: { afterObjectsStored?: () => void | Promise<void> };
}

export type IngestResult =
  | { status: "imported"; messageId: string; mailboxCount: number }
  | { status: "duplicate"; messageId: string | null }
  | { status: "unmatched" }
  /** A routing rule refused it for every recipient it had: not kept. */
  | { status: "rejected" }
  /**
   * Never delivered: its domain was deleted, or archived with the receipt
   * discarded by the owner, or the provider received it before the
   * domain's boundary (archived-period mail).
   */
  | { status: "discarded" };

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

function checksum(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function errorCode(error: unknown) {
  if (error instanceof InboundIngestionError) return error.code;
  if (error instanceof RawEmailError) return error.code;
  if (error instanceof MailProviderError) return error.code;
  return "INBOUND_PROCESSING_FAILED";
}

async function acknowledgeQuietly(input: IngestInput) {
  // The message is already ours: a provider that fails to forget it only
  // delays its own clean-up (SES's drop box expires within a day).
  await input.receiving.acknowledge(input.notice).catch((error: unknown) => {
    logPrivateError("inbound_acknowledge_failed", {
      domainId: input.domainId,
      provider: input.provider,
      errorCode: errorCode(error),
    });
  });
}

/**
 * Mail that is never delivered: its domain was deleted, its
 * archive's open receipts were discarded by the owner, or the provider
 * received it before the domain's boundary. The receipt is discarded and
 * anything staged for it is purged.
 */
async function discardReceipt(
  ctx: RequestContext, transaction: Prisma.TransactionClient,
  input: IngestInput,
  receiptId: string,
  stagedMessageId: string | null,
  correlationId: string,
  reason: string | null = null,
) {
  await transaction.inboundReceipt.update({
    where: { id: receiptId },
    data: { status: "discarded", leaseExpiresAt: null, lastErrorCode: reason },
  });
  const staged = stagedMessageId
    ? await transaction.message.count({
        where: { id: stagedMessageId, status: "STAGING" },
      })
    : 0;
  if (stagedMessageId && staged > 0) {
    await requestPurgeIfUnreferenced(transaction, ctx, {
      messageId: stagedMessageId,
      now: new Date(),
      force: true,
    });
  }
}

/**
 * Takes the domain's lock shared, so an archive or delete can't cross the
 * commit, and says whether the domain still delivers: active, or archiving
 * (finishing what it accepted).
 */
async function lockLiveDomain(
  ctx: RequestContext,
  transaction: Prisma.TransactionClient,
  input: Pick<IngestInput, "domainId">,
) {
  await lockDomainShared(transaction, ctx, input.domainId);
  const live = await transaction.domain.count({
    where: { id: input.domainId, lifecycle: { in: DELIVERING } },
  });
  return live > 0;
}

/**
 * One provider account can hold several domains, and one email to addresses
 * on two of them arrives once. The other live domains that receive through
 * the same connection and are named among the recipients, each with its
 * own routing.
 */
async function otherDomainPlans(
  ctx: RequestContext,
  input: IngestInput,
  raw: RawInboundEmail,
  mail: { from: string | null; subject: string | null },
) {
  if (!input.receiving.accountInbox) return [];
  const names = new Set(
    raw.envelopeRecipients.flatMap((value) => {
      const address = normalizeMailboxAddress(value);
      return address ? [address.slice(address.lastIndexOf("@") + 1)] : [];
    }),
  );
  const domains = await prisma.domain.findMany({
    where: {
      id: { not: input.domainId },
      name: { in: [...names] },
      lifecycle: { in: DELIVERING },
      receivingConnectionId: input.connectionId,
    },
    select: { id: true, receivingSince: true },
    orderBy: { id: "asc" },
  });
  const plans: Array<{ domainId: string; plan: RoutingPlan }> = [];
  for (const domain of domains) {
    if (receivedBeforeBoundary(raw.receivedAt, domain.receivingSince)) continue;
    const routing = await loadRoutingConfig(ctx, domain.id);
    if (!routing) continue;
    plans.push({
      domainId: domain.id,
      plan: planRouting(routing, { recipients: raw.envelopeRecipients, ...mail }),
    });
  }
  return plans;
}

function joinPlans(plans: readonly RoutingPlan[]): RoutingPlan {
  return {
    routes: plans.flatMap((plan) => plan.routes),
    deliveries: plans.flatMap((plan) => plan.deliveries),
    forwards: plans.flatMap((plan) => plan.forwards),
  };
}

function recipientRows(email: ParsedInboundEmail) {
  const groups = [
    ["TO", email.to],
    ["CC", email.cc],
    ["BCC", email.bcc],
    ["REPLY_TO", email.replyTo],
  ] as const;
  return groups.flatMap(([type, addresses]) =>
    addresses.flatMap((value, ordinal) => {
      const mailbox = splitMailbox(value);
      return mailbox ? [{ type, ...mailbox, ordinal }] : [];
    }),
  );
}

async function findThreadId(
  ctx: RequestContext,
  inReplyTo: string | null,
  references: string[],
  ownMessageId: string | null,
) {
  // Exact RFC identities only. A message's own Message-ID counts
  // too: a copy of mail sent from here comes back with the id it was sent
  // with. Sent mail matches by the id it went out with as well, when the
  // provider replaced ours (Amazon SES).
  const candidates = [
    ...new Set([inReplyTo, ...references, ownMessageId].filter(Boolean)),
  ] as string[];
  if (candidates.length === 0) return null;
  const parent = await prisma.message.findFirst({
    where: {
      status: "READY",
      OR: [
        { rfcMessageId: { in: candidates } },
        { deliveredRfcMessageId: { in: candidates } },
      ],
    },
    orderBy: { providerTimestamp: "desc" },
    select: { threadId: true },
  });
  return parent?.threadId ?? null;
}

function findStagedMessage(input: IngestInput) {
  return prisma.message.findFirst({
    where: {
      provider: input.provider,
      providerMessageId: input.providerMessageId,
    },
    include: { attachments: true, storageObjects: true },
  });
}

/**
 * Writes the message as STAGING with its recipients, attachment rows and a
 * manifest entry for every object it will store. Nothing is visible yet. A
 * retry finds the same rows again: attachments by their place in the email.
 */
async function stageMessage(ctx: RequestContext, input: {
  request: IngestInput;
  receiptId: string;
  raw: RawInboundEmail;
  email: ParsedInboundEmail;
  html: string | null;
}) {
  const existing = await findStagedMessage(input.request);
  if (existing) return adoptLegacyStaging(existing, input);

  const { request, email } = input;
  const messageId = crypto.randomUUID();
  const existingThreadId = await findThreadId(
    ctx,
    email.inReplyTo,
    email.references,
    email.rfcMessageId,
  );
  const threadId = existingThreadId ?? crypto.randomUUID();
  const attachments = email.attachments.map((attachment) => ({
    id: crypto.randomUUID(),
    partOrdinal: attachment.ordinal,
    filename: attachment.filename,
    declaredContentType: attachment.contentType,
    sizeBytes: BigInt(attachment.bytes.byteLength),
    disposition: attachment.disposition,
    contentId: attachment.contentId,
  }));
  const authentication = recordedAuthentication({
    providerVerdict: input.raw.verdict,
    authenticationResults: email.authenticationResults,
    trustedAuthServIds: request.receiving.trustedAuthServIds,
  });

  try {
    await prisma.$transaction(async (transaction) => {
      // Nothing is staged for a domain archived or deleted meanwhile: that has
      // discarded the receipt, and a staged copy would outlive it. The lock keeps an archive or delete from crossing this.
      if (!(await lockLiveDomain(ctx, transaction, request))) {
        throw new InboundIngestionError("DOMAIN_REMOVED");
      }
      if (request.receiving.noticePerRecipient) {
        // Two copies of one email must not both be staged (see
        // joinIdenticalCopy); the second waits and then joins.
        await lockIdenticalCopies(transaction, ctx, checksum(input.raw.bytes));
        if (await findIdenticalCopy(transaction, request, checksum(input.raw.bytes))) {
          throw new InboundIngestionError("IDENTICAL_COPY_IN_PROGRESS");
        }
      }
      if (!existingThreadId) {
        await transaction.thread.create({
          data: { id: threadId },
        });
      }
      await transaction.message.create({
        data: {
          id: messageId,
          threadId,
          direction: "INBOUND",
          status: "STAGING",
          provider: request.provider,
          providerMessageId: request.providerMessageId,
          providerTimestamp: input.raw.receivedAt,
          rfcMessageId: email.rfcMessageId,
          inReplyTo: email.inReplyTo,
          references: email.references,
          fromAddress: email.from,
          subject: email.subject,
          textBody: email.text,
          headers: email.headers,
          spfResult: authentication.spf,
          dkimResult: authentication.dkim,
          dmarcResult: authentication.dmarc,
          authResultsSource: authentication.source,
        },
      });
      const recipients = recipientRows(email);
      if (recipients.length > 0) {
        await transaction.messageRecipient.createMany({
          data: recipients.map((recipient) => ({
            ...recipient,
            messageId,
          })),
        });
      }
      if (attachments.length > 0) {
        await transaction.messageAttachment.createMany({
          data: attachments.map((attachment) => ({
            ...attachment,
            messageId,
          })),
        });
      }
      const bodies = configuredMailBucket("bodies");
      await transaction.storageObject.createMany({
        data: [
          // The original is always kept. Its checksum is fixed
          // now, before anything is stored, so a retry that gets different
          // bytes can't pair them with rows parsed from these.
          {
            messageId,
            kind: "RAW_SOURCE" as const,
            bucket: bodies,
            objectKey: `messages/${messageId}/raw.eml`,
            sha256: checksum(input.raw.bytes),
            sizeBytes: BigInt(input.raw.bytes.byteLength),
          },
          ...(input.html
            ? [
                {
                  messageId,
                  kind: "HTML_BODY" as const,
                  bucket: bodies,
                  objectKey: `messages/${messageId}/body.html`,
                },
              ]
            : []),
          ...attachments.map((attachment) => ({
            messageId,
            attachmentId: attachment.id,
            kind: "ATTACHMENT" as const,
            bucket: configuredMailBucket("attachments"),
            objectKey: `messages/${messageId}/attachments/${attachment.id}`,
          })),
        ],
      });
      await transaction.inboundReceipt.update({
        where: { id: input.receiptId },
        data: { messageId },
      });
    });
  } catch (error) {
    // Another worker staged it first; use theirs.
    if (!isUniqueConstraintError(error)) throw error;
  }

  const staged = await findStagedMessage(request);
  if (!staged) throw new InboundIngestionError("MESSAGE_STAGING_FAILED");
  return staged;
}

type StagedMessage = NonNullable<Awaited<ReturnType<typeof findStagedMessage>>>;

/**
 * Mail staged by an older pipeline (shaped for Resend alone) may have no raw
 * manifest, a raw manifest without a checksum, attachment rows known only by
 * the provider's attachment id, or no HTML manifest. This brings such a
 * staging up to the current shape, matching attachments to the parsed parts by
 * name and size, then by order, so a retry finishes it instead of stopping.
 * Staging made now already has this shape and is returned unchanged.
 */
async function adoptLegacyStaging(
  message: StagedMessage,
  input: {
    request: IngestInput;
    raw: RawInboundEmail;
    email: ParsedInboundEmail;
    html: string | null;
  },
): Promise<StagedMessage> {
  if (message.status !== "STAGING") return message;
  const rawObject = message.storageObjects.find((object) => object.kind === "RAW_SOURCE");
  const htmlObject = message.storageObjects.find((object) => object.kind === "HTML_BODY");
  const legacyAttachments = message.attachments.filter(
    (attachment) => attachment.partOrdinal === null,
  );
  const needsRaw = !rawObject || (!rawObject.sha256 && rawObject.state === "STAGED");
  const needsHtml = Boolean(input.html) && !htmlObject;
  if (!needsRaw && !needsHtml && legacyAttachments.length === 0) return message;

  const claimed = new Set(
    message.attachments.flatMap((attachment) =>
      attachment.partOrdinal === null ? [] : [attachment.partOrdinal],
    ),
  );
  const free = input.email.attachments.filter((part) => !claimed.has(part.ordinal));
  const matches = new Map<string, number>();
  // First the rows whose name and size identify one part exactly.
  for (const row of legacyAttachments) {
    const candidates = free.filter(
      (part) =>
        part.filename === row.filename &&
        row.sizeBytes !== null &&
        BigInt(part.bytes.byteLength) === row.sizeBytes &&
        ![...matches.values()].includes(part.ordinal),
    );
    if (candidates.length === 1) matches.set(row.id, candidates[0].ordinal);
  }
  // Then the rest in order.
  const leftRows = legacyAttachments.filter((row) => !matches.has(row.id));
  const leftParts = free.filter((part) => ![...matches.values()].includes(part.ordinal));
  if (leftRows.length > leftParts.length) {
    throw new InboundIngestionError("LEGACY_STAGING_UNMATCHED");
  }
  leftRows.forEach((row, index) => matches.set(row.id, leftParts[index].ordinal));
  const extraParts = leftParts.slice(leftRows.length);

  await prisma.$transaction(async (transaction) => {
    const bodies = configuredMailBucket("bodies");
    if (!rawObject) {
      await transaction.storageObject.create({
        data: {
          messageId: message.id,
          kind: "RAW_SOURCE",
          bucket: bodies,
          objectKey: `messages/${message.id}/raw.eml`,
          sha256: checksum(input.raw.bytes),
          sizeBytes: BigInt(input.raw.bytes.byteLength),
        },
      });
    } else if (needsRaw) {
      await transaction.storageObject.update({
        where: { id: rawObject.id },
        data: {
          sha256: checksum(input.raw.bytes),
          sizeBytes: BigInt(input.raw.bytes.byteLength),
        },
      });
    }
    if (needsHtml) {
      await transaction.storageObject.create({
        data: {
          messageId: message.id,
          kind: "HTML_BODY",
          bucket: bodies,
          objectKey: `messages/${message.id}/body.html`,
        },
      });
    }
    for (const [attachmentId, partOrdinal] of matches) {
      await transaction.messageAttachment.update({
        where: { id: attachmentId },
        data: { partOrdinal },
      });
    }
    for (const part of extraParts) {
      const attachmentId = crypto.randomUUID();
      await transaction.messageAttachment.create({
        data: {
          id: attachmentId,
          messageId: message.id,
          partOrdinal: part.ordinal,
          filename: part.filename,
          declaredContentType: part.contentType,
          sizeBytes: BigInt(part.bytes.byteLength),
          disposition: part.disposition,
          contentId: part.contentId,
        },
      });
      await transaction.storageObject.create({
        data: {
          messageId: message.id,
          attachmentId,
          kind: "ATTACHMENT",
          bucket: configuredMailBucket("attachments"),
          objectKey: `messages/${message.id}/attachments/${attachmentId}`,
        },
      });
    }
  });
  const adopted = await findStagedMessage(input.request);
  if (!adopted) throw new InboundIngestionError("MESSAGE_STAGING_FAILED");
  return adopted;
}

async function lockIdenticalCopies(
  transaction: Pick<Prisma.TransactionClient, "$executeRaw">,
  ctx: RequestContext,
  rawChecksum: string,
) {
  await transaction.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`identical:${rawChecksum}`}, 0))
  `;
}

/** Another provider message with exactly these original bytes, if any. */
async function findIdenticalCopy(
  database: Pick<Prisma.TransactionClient, "storageObject">,
  input: IngestInput,
  rawChecksum: string,
) {
  const object = await database.storageObject.findFirst({
    where: {
      kind: "RAW_SOURCE",
      sha256: rawChecksum,
      message: {
        provider: input.provider,
        providerMessageId: { not: input.providerMessageId },
        status: { in: ["STAGING", "READY"] },
        purgeRequestedAt: null,
      },
    },
    select: { message: { select: { id: true, status: true } } },
  });
  return object?.message ?? null;
}

/**
 * A provider that hands over one copy per recipient (Cloudflare) gives one
 * email to three of your addresses as three identical originals. The first
 * becomes the message; the others add their mailbox to it.
 * While the first is still being staged, the others wait and retry.
 */
async function joinIdenticalCopy(
  ctx: RequestContext, input: IngestInput,
  receiptId: string,
  raw: RawInboundEmail,
  plan: RoutingPlan,
  email: ParsedInboundEmail,
  spam: MessageAssessment,
  correlationId: string,
): Promise<IngestResult | null> {
  const accounts = plan.deliveries;
  const rawChecksum = checksum(raw.bytes);
  const copy = await findIdenticalCopy(prisma, input, rawChecksum);
  if (!copy) return null;
  if (copy.status !== "READY") {
    throw new InboundIngestionError("IDENTICAL_COPY_IN_PROGRESS");
  }
  const joined = await prisma.$transaction(async (transaction) => {
    if (!(await lockLiveDomain(ctx, transaction, input))) {
      await discardReceipt(ctx, transaction, input, receiptId, null, correlationId);
      return "discarded" as const;
    }
    await lockIdenticalCopies(transaction, ctx, rawChecksum);
    // A purge of the copy's last mailbox can't cross this join:
    // under the same lock, join only a message that is still live.
    await lockMessageReferences(transaction, ctx, copy.id);
    const live = await transaction.message.findFirst({
      where: { id: copy.id, status: "READY", purgeRequestedAt: null },
      select: { id: true },
    });
    if (!live) return false;
    await deliverCopies(ctx, transaction, input, copy.id, plan, email, spam, raw.receivedAt);
    await transaction.inboundReceipt.update({
      where: { id: receiptId },
      data: {
        status: "completed",
        messageId: copy.id,
        completedAt: new Date(),
        leaseExpiresAt: null,
        lastErrorCode: null,
      },
    });
    await appendAuditEvent(transaction, ctx, {
      action: "mail.receive",
      targetType: "message",
      targetId: copy.id,
      safeMetadata: {
        domainId: input.domainId,
        provider: input.provider,
        mailboxCount: accounts.length,
      },
    });
    return true;
  });
  if (joined === "discarded") return { status: "discarded" };
  // The copy is being purged: this one becomes its own message.
  if (!joined) return null;
  await acknowledgeQuietly(input);
  return { status: "imported", messageId: copy.id, mailboxCount: accounts.length };
}

async function storeObject(
  object: { id: string; kind: string; objectKey: string },
  bytes: Uint8Array,
  contentType: string,
) {
  const bucket = object.kind === "ATTACHMENT" ? "attachments" : "bodies";
  await putMailObject({ bucket, key: object.objectKey, bytes, contentType });
  const stored = await prisma.storageObject.updateMany({
    // Purged meanwhile (its domain was deleted): the copy just
    // written must not stay behind.
    where: { id: object.id, state: { notIn: ["DELETE_PENDING", "DELETED"] } },
    data: {
      state: "AVAILABLE",
      sha256: checksum(bytes),
      sizeBytes: BigInt(bytes.byteLength),
      availableAt: new Date(),
      lastErrorCode: null,
    },
  });
  if (stored.count !== 1) {
    await deleteMailObject({ bucket, key: object.objectKey });
    throw new InboundIngestionError("MESSAGE_PURGED");
  }
}

/** One mailbox copy per address the mail was routed to. */
/**
 * When a received copy is listed: when the mail reached the provider, so
 * mail fetched late (after an outage, or once a catch-all was set) takes
 * its place by arrival, not at the top. Never later than now.
 */
export function listedAt(arrivedAt: Date, now = new Date()) {
  return Number.isNaN(arrivedAt.getTime()) || arrivedAt > now ? now : arrivedAt;
}

function mailboxItems(messageId: string, deliveries: ClassifiedDelivery[], arrivedAt: Date) {
  const createdAt = listedAt(arrivedAt);
  return deliveries.map((delivery) => ({
    messageId,
    createdAt,
    accountId: delivery.accountId,
    folder: delivery.folder,
    labels: delivery.labels,
    isRead: false,
    spamScore: delivery.spamScore,
    spamReasons: delivery.spamReasons,
  }));
}

/**
 * Creates the copies, each scored for spam against its address, then
 * queues the forwards. A forward whose address keeps the mail in Spam isn't
 * sent: forwarding mustn't pass spam on.
 */
async function deliverCopies(
  ctx: RequestContext, transaction: Prisma.TransactionClient,
  input: IngestInput,
  messageId: string,
  plan: RoutingPlan,
  email: ParsedInboundEmail,
  spam: MessageAssessment,
  arrivedAt: Date,
) {
  const deliveries = await classifyDeliveries(transaction, ctx, plan.deliveries, spam, email.from);
  await transaction.mailboxItem.createMany({
    data: mailboxItems(messageId, deliveries, arrivedAt),
    skipDuplicates: true,
  });
  const inSpam = new Set(deliveries.filter((delivery) => delivery.folder === "SPAM").map((delivery) => delivery.accountId));
  const forwards = plan.forwards.filter((forward) => !inSpam.has(forward.accountId));
  if (forwards.length < plan.forwards.length) {
    await appendAuditEvent(transaction, ctx, {
      action: "mail.forward.skip",
      targetType: "message",
      targetId: messageId,
      reasonCode: "SPAM",
      safeMetadata: { ruleCount: plan.forwards.length - forwards.length },
    });
  }
  await enqueueForwards(ctx, transaction, input, messageId, forwards, email);
}

/**
 * Stages the forwards a rule asked for, in the transaction that delivers the
 * mail, unless the loop guard stops them: mail this install
 * forwarded before, or one forwarded too many times, is only delivered.
 */
async function enqueueForwards(
  ctx: RequestContext, transaction: Prisma.TransactionClient,
  input: IngestInput,
  messageId: string,
  forwards: Forward[],
  email: ParsedInboundEmail,
) {
  if (forwards.length === 0) return;
  const blocked = forwardBlock(forwardChain(email.headers), getInstallId());
  if (blocked) {
    await appendAuditEvent(transaction, ctx, {
      action: "mail.forward.skip",
      targetType: "message",
      targetId: messageId,
      reasonCode: blocked,
      safeMetadata: { ruleCount: forwards.length },
    });
    return;
  }
  for (const forward of forwards) {
    await enqueueJob(transaction, ctx, {
      queue: "outbound",
      type: "mail.forward_message",
      payload: { messageId, ruleId: forward.ruleId },
      idempotencyKey: `forward:${messageId}:${forward.ruleId}`,
      maxAttempts: 8,
    });
  }
}

/**
 * A rule refused the mail: nothing is kept. The receipt is discarded
 * with the reason REJECTED_BY_RULE and the provider told it's done with, so
 * catch-up doesn't bring it back.
 */
async function rejectReceipt(
  ctx: RequestContext, input: IngestInput,
  receiptId: string,
  stagedMessageId: string | null,
  plan: RoutingPlan,
  correlationId: string,
): Promise<IngestResult> {
  const rejected = await prisma.$transaction(async (transaction) => {
    // Settled like other mail that is never delivered; a removal that
    // discarded it first keeps it so.
    const open = await transaction.inboundReceipt.count({
      where: { id: receiptId, status: { not: "discarded" } },
    });
    if (open === 0) return false;
    await discardReceipt(ctx, transaction, input, receiptId, stagedMessageId, correlationId, "REJECTED_BY_RULE");
    await appendAuditEvent(transaction, ctx, {
      action: "mail.reject",
      targetType: "inbound_receipt",
      targetId: receiptId,
      reasonCode: "REJECTED_BY_RULE",
      safeMetadata: {
        domainId: input.domainId,
        provider: input.provider,
        ruleId: plan.routes.find((route) => route.outcome === "reject")?.ruleId,
      },
    });
    return true;
  });
  if (!rejected) return { status: "discarded" };
  await acknowledgeQuietly(input);
  return { status: "rejected" };
}

async function completeReceipt(input: IngestInput, receiptId: string, messageId: string) {
  await prisma.inboundReceipt.update({
    where: { id: receiptId },
    data: {
      status: "completed",
      messageId,
      completedAt: new Date(),
      leaseExpiresAt: null,
      lastErrorCode: null,
    },
  });
}

/**
 * The one inbound pipeline for every provider: fetch the raw
 * email, store it, parse it with postal-mime, store its HTML and
 * attachments, scan, then make the message and all its mailbox items
 * visible in one transaction. Imports enter at the same point.
 */
export async function ingestInboundEmail(ctx: RequestContext, input: IngestInput): Promise<IngestResult> {
  const correlationId = input.correlationId ?? ctx.correlationId;
  const claim = await claimReceipt(ctx, input);
  if (claim.status === "duplicate") {
    await acknowledgeQuietly(input);
    return { status: "duplicate", messageId: claim.messageId };
  }

  try {
    // An archive or delete already committed: nothing of the domain's is
    // delivered. One landing later is caught under the lock at the commit.
    const domain = await prisma.domain.findFirst({
      where: { id: input.domainId },
      select: { lifecycle: true, receivingSince: true },
    });
    if (!domain || !DELIVERING.includes(domain.lifecycle)) {
      await prisma.$transaction((transaction) =>
        discardReceipt(ctx, transaction, input, claim.receiptId, claim.messageId, correlationId),
      );
      return { status: "discarded" };
    }
    // Received by the provider before the domain's boundary: never ours. It
    // is taken off the provider's drop box (only this email), so catch-up
    // doesn't find it again.
    const beforeBoundary = async () => {
      await prisma.$transaction((transaction) =>
        discardReceipt(ctx, transaction, input, claim.receiptId, claim.messageId, correlationId, "RECEIVED_BEFORE_BOUNDARY"),
      );
      await acknowledgeQuietly(input);
      return { status: "discarded" } as const;
    };
    if (receivedBeforeBoundary(input.notice.occurredAt, domain.receivingSince)) {
      return beforeBoundary();
    }

    const ready = await prisma.message.findFirst({
      where: {
        provider: input.provider,
        providerMessageId: input.providerMessageId,
        status: "READY",
      },
      select: { id: true },
    });
    if (ready) {
      await completeReceipt(input, claim.receiptId, ready.id);
      await acknowledgeQuietly(input);
      return { status: "duplicate", messageId: ready.id };
    }

    const raw = await input.receiving.fetchRaw(input.notice);
    if (raw.providerMessageId !== input.providerMessageId) {
      throw new InboundIngestionError("PROVIDER_EMAIL_ID_MISMATCH");
    }
    if (
      raw.bytes.byteLength > Math.min(input.receiving.maxRawBytes, MAX_RAW_EMAIL_BYTES)
    ) {
      throw new InboundIngestionError("RAW_SOURCE_TOO_LARGE");
    }
    if (receivedBeforeBoundary(raw.receivedAt, domain.receivingSince)) {
      return beforeBoundary();
    }

    const email = await parseRawEmail(raw.bytes);
    // Spam: the message's own signals, once; each address adds what
    // it knows about the sender when its copy is created.
    const spam = assessInboundEmail(
      email,
      recordedAuthentication({
        providerVerdict: raw.verdict,
        authenticationResults: email.authenticationResults,
        trustedAuthServIds: input.receiving.trustedAuthServIds,
      }),
    );
    // Routing: rules, then the address, an alias, the catch-all.
    const routing = await loadRoutingConfig(ctx, input.domainId);
    const mail = { from: email.from || null, subject: email.subject };
    const ownPlan: RoutingPlan = routing
      ? planRouting(routing, { recipients: raw.envelopeRecipients, ...mail })
      : { routes: [], deliveries: [], forwards: [] };
    const others = await otherDomainPlans(ctx, input, raw, mail);
    const plan = joinPlans([ownPlan, ...others.map((other) => other.plan)]);
    const accounts = plan.deliveries;
    if (accounts.length === 0 && plan.routes.some((route) => route.outcome === "reject")) {
      return rejectReceipt(ctx, input, claim.receiptId, claim.messageId, plan, correlationId);
    }
    if (accounts.length === 0) {
      // A removal that committed meanwhile discarded it: it stays so.
      const kept = await prisma.inboundReceipt.updateMany({
        where: { id: claim.receiptId, status: { not: "discarded" } },
        data: { status: "unmatched", leaseExpiresAt: null, lastErrorCode: null },
      });
      if (kept.count === 0) return { status: "discarded" };
      // Never acknowledged: nothing of it is ours yet, and a drop box would
      // delete the only copy. It stays retryable.
      return { status: "unmatched" };
    }

    if (input.receiving.noticePerRecipient) {
      const joined = await joinIdenticalCopy(ctx, input, claim.receiptId, raw, plan, email, spam, correlationId);
      if (joined) return joined;
    }

    const html = displayHtml(email);
    let message: Awaited<ReturnType<typeof stageMessage>>;
    try {
      message = await stageMessage(ctx, {
        request: input,
        receiptId: claim.receiptId,
        raw,
        email,
        html,
      });
    } catch (error) {
      if (error instanceof InboundIngestionError && error.code === "DOMAIN_REMOVED") return { status: "discarded" };
      throw error;
    }
    if (message.status === "READY") {
      await completeReceipt(input, claim.receiptId, message.id);
      await acknowledgeQuietly(input);
      return { status: "duplicate", messageId: message.id };
    }

    const rawObject = message.storageObjects.find((object) => object.kind === "RAW_SOURCE");
    if (!rawObject) throw new InboundIngestionError("RAW_SOURCE_MANIFEST_MISSING");
    // A retry must be storing the same email the first attempt staged.
    if (rawObject.sha256 !== checksum(raw.bytes)) {
      throw new InboundIngestionError("RAW_SOURCE_CHANGED");
    }
    await storeObject(rawObject, raw.bytes, "message/rfc822");

    const htmlObject = message.storageObjects.find((object) => object.kind === "HTML_BODY");
    if (htmlObject && html) {
      await storeObject(htmlObject, new TextEncoder().encode(html), "text/html; charset=utf-8");
    }

    const scanner = input.scanner ?? createConfiguredAttachmentScanner();
    for (const attachment of message.attachments) {
      const part = email.attachments.find(
        (candidate) => candidate.ordinal === attachment.partOrdinal,
      );
      if (!part) throw new InboundIngestionError("ATTACHMENT_PART_MISSING");
      const object = message.storageObjects.find(
        (candidate) => candidate.attachmentId === attachment.id,
      );
      if (!object) throw new InboundIngestionError("ATTACHMENT_MANIFEST_MISSING");
      const detectedContentType = detectContentType(part.bytes);
      await storeObject(object, part.bytes, part.contentType ?? detectedContentType);
      const scan = await scanner.scan(part.bytes);
      await prisma.messageAttachment.update({
        where: { id: attachment.id },
        data: {
          detectedContentType,
          sizeBytes: BigInt(part.bytes.byteLength),
          sha256: checksum(part.bytes),
          scanStatus: scan.status,
          scanDetailCode: scan.detailCode,
          scannedAt: new Date(),
          // The risky-file rules run whether or not a scanner does.
          riskReasons: assessAttachmentRisk({ filename: part.filename, bytes: part.bytes }),
          riskCheckedAt: new Date(),
        },
      });
    }
    await input.boundaryHooks?.afterObjectsStored?.();

    const committed = await prisma.$transaction(async (transaction) => {
      // A removal can't cross the commit: it waits, then deletes this mail
      // with the rest; or it came first, and this mail is never delivered.
      if (!(await lockLiveDomain(ctx, transaction, input))) {
        await discardReceipt(ctx, transaction, input, claim.receiptId, message.id, correlationId);
        return false;
      }
      // Another domain archived or deleted meanwhile gets no copy.
      const live: RoutingPlan[] = [ownPlan];
      for (const other of others) {
        if (await lockLiveDomain(ctx, transaction, other)) live.push(other.plan);
      }
      await deliverCopies(ctx, transaction, input, message.id, joinPlans(live), email, spam, raw.receivedAt);
      await transaction.message.update({
        where: { id: message.id },
        data: { status: "READY", readyAt: new Date() },
      });
      await transaction.inboundReceipt.update({
        where: { id: claim.receiptId },
        data: {
          status: "completed",
          messageId: message.id,
          completedAt: new Date(),
          leaseExpiresAt: null,
          lastErrorCode: null,
        },
      });
      // Push is sent by the worker after the message is visible, never from
      // the webhook request.
      await enqueueJob(transaction, ctx, {
        queue: "outbound",
        type: "push.notify_new_mail",
        payload: { messageId: message.id },
        idempotencyKey: `push-new-mail:${message.id}`,
        maxAttempts: 8,
      });
      await appendAuditEvent(transaction, ctx, {
        action: "mail.receive",
        targetType: "message",
        targetId: message.id,
        safeMetadata: {
          domainId: input.domainId,
          provider: input.provider,
          mailboxCount: accounts.length,
          attachmentCount: message.attachments.length,
        },
      });
      return true;
    });
    if (!committed) return { status: "discarded" };
    await acknowledgeQuietly(input);

    return { status: "imported", messageId: message.id, mailboxCount: accounts.length };
  } catch (error) {
    await failReceipt(claim.receiptId, ctx, errorCode(error));
    throw error;
  }
}
