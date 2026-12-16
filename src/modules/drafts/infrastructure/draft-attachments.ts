import crypto from "node:crypto";
import type { RequestContext } from "@/platform/context";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import {
  configuredMailBucket,
  copyMailObject,
  deleteMailObject,
  putMailObject,
  readMailObject,
} from "@/platform/storage/mail-objects";
import {
  appendAuditEvent,
} from "@/platform/audit/infrastructure/audit-events";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import { WorkerJobError } from "@/platform/jobs/domain/job-contracts";
import {
  createConfiguredAttachmentScanner,
  detectContentType,
  type AttachmentScanner,
} from "@/modules/attachments";
import { attachmentRisks } from "@/modules/mailbox";

// Limits as Mailflare.
export const MAX_DRAFT_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 25_000_000;
export const MAX_TOTAL_ATTACHMENT_BYTES = 25_000_000;
export const MAX_UPLOAD_REQUEST_BYTES = 30 * 1024 * 1024;

const LIVE_STATES = ["CHECKING", "READY", "REJECTED"] as const;

export class DraftAttachmentError extends Error {
  constructor(
    public readonly code:
      | "DRAFT_NOT_FOUND"
      | "ATTACHMENT_NOT_FOUND"
      | "TOO_MANY_ATTACHMENTS"
      | "ATTACHMENT_TOO_LARGE"
      | "ATTACHMENTS_TOO_LARGE"
      | "EMPTY_ATTACHMENT"
      | "DRAFT_REVISION_CONFLICT"
      | "INVALID_UPLOAD_KEY"
      | "UPLOAD_UNCONFIRMED",
  ) {
    super(code);
    this.name = "DraftAttachmentError";
  }
}

export type UploadedFile = {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
};

export const draftAttachmentSelect = {
  id: true,
  filename: true,
  declaredContentType: true,
  detectedContentType: true,
  sizeBytes: true,
  state: true,
  scanStatus: true,
  rejectReason: true,
  clientUploadKey: true,
} satisfies Prisma.DraftAttachmentSelect;

export function serializeDraftAttachment(
  row: Prisma.DraftAttachmentGetPayload<{ select: typeof draftAttachmentSelect }>,
) {
  return {
    id: row.id,
    filename: row.filename,
    contentType: row.detectedContentType ?? row.declaredContentType,
    sizeBytes: Number(row.sizeBytes),
    state: row.state,
    rejectReason: row.rejectReason,
    clientUploadKey: row.clientUploadKey,
  };
}

/** A file name safe to store and to put in a mail header. */
export function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    // Control characters, and the bidi controls that disguise extensions.
    .replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, "")
    .trim()
    .slice(0, 200);
  return cleaned.length > 0 ? cleaned : "attachment";
}

function checkLimits(existing: bigint[], files: UploadedFile[]) {
  if (files.some((file) => file.bytes.byteLength === 0)) {
    throw new DraftAttachmentError("EMPTY_ATTACHMENT");
  }
  if (existing.length + files.length > MAX_DRAFT_ATTACHMENTS) {
    throw new DraftAttachmentError("TOO_MANY_ATTACHMENTS");
  }
  if (files.some((file) => file.bytes.byteLength > MAX_ATTACHMENT_BYTES)) {
    throw new DraftAttachmentError("ATTACHMENT_TOO_LARGE");
  }
  const total =
    existing.reduce((sum, size) => sum + Number(size), 0) +
    files.reduce((sum, file) => sum + file.bytes.byteLength, 0);
  if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
    throw new DraftAttachmentError("ATTACHMENTS_TOO_LARGE");
  }
}

async function liveSizes(
  database: Pick<Prisma.TransactionClient, "draftAttachment">,
  ctx: RequestContext,
  draftId: string,
) {
  const rows = await database.draftAttachment.findMany({
    where: { draftId, state: { in: [...LIVE_STATES] } },
    select: { sizeBytes: true },
  });
  return rows.map((row) => row.sizeBytes);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UPLOAD_KEY = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Locks an active draft for the rest of the transaction and checks it is at
 * the revision the caller last saw. Uploads, removals,
 * discards and sends all take this lock, so they happen one at a time.
 */
async function lockDraftAt(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  draftId: string,
  expectedRevision: number,
) {
  const locked = await transaction.$queryRaw<Array<{ revision: number }>>`
    SELECT revision FROM drafts
    WHERE id = ${draftId}::uuid
      AND status = 'ACTIVE'
    FOR UPDATE`;
  if (locked.length !== 1) throw new DraftAttachmentError("DRAFT_NOT_FOUND");
  if (locked[0].revision !== expectedRevision) {
    throw new DraftAttachmentError("DRAFT_REVISION_CONFLICT");
  }
}

async function replayUpload(ctx: RequestContext, draftId: string, clientUploadKey: string) {
  const existing = await prisma.draftAttachment.findFirst({
    where: { draftId, clientUploadKey },
    select: draftAttachmentSelect,
  });
  if (!existing) return null;
  const draft = await prisma.draft.findFirst({
    where: { id: draftId },
    select: { revision: true },
  });
  return {
    revision: draft?.revision ?? 0,
    attachments: [serializeDraftAttachment(existing)],
    replayed: true,
  };
}

/**
 * Stores one uploaded file in quarantine for a draft: the bytes
 * go to storage, then one transaction records it, bumps the draft revision,
 * stages a check job and audits. Nothing here inspects the content; the
 * worker does that before the file can be sent.
 *
 * - The client's upload key makes a retry return the file already stored.
 * - The draft must still be at `expectedRevision`.
 * - Stored bytes are deleted only when the transaction certainly rolled back;
 *   after an uncertain commit they are kept, and orphan repair handles them
 *   if nothing records them.
 */
export async function storeDraftAttachments(ctx: RequestContext, input: {
  draftId: string;
  expectedRevision: number;
  clientUploadKey: string;
  file: UploadedFile;
}) {
  if (!UUID.test(input.draftId)) throw new DraftAttachmentError("DRAFT_NOT_FOUND");
  if (!UPLOAD_KEY.test(input.clientUploadKey)) throw new DraftAttachmentError("INVALID_UPLOAD_KEY");
  const replay = await replayUpload(ctx, input.draftId, input.clientUploadKey);
  if (replay) return replay;

  const draft = await prisma.draft.findFirst({
    where: { id: input.draftId, status: "ACTIVE" },
    select: { revision: true },
  });
  if (!draft) throw new DraftAttachmentError("DRAFT_NOT_FOUND");
  if (draft.revision !== input.expectedRevision) {
    throw new DraftAttachmentError("DRAFT_REVISION_CONFLICT");
  }
  checkLimits(await liveSizes(prisma, ctx, input.draftId), [input.file]);

  const id = crypto.randomUUID();
  const file = {
    id,
    filename: cleanFilename(input.file.filename),
    declaredContentType: (input.file.contentType || "application/octet-stream").slice(0, 255),
    sizeBytes: BigInt(input.file.bytes.byteLength),
    sha256: crypto.createHash("sha256").update(input.file.bytes).digest("hex"),
    objectKey: `quarantine/drafts/${input.draftId}/${id}`,
  };
  await putMailObject({
    bucket: "attachments",
    key: file.objectKey,
    bytes: input.file.bytes,
    contentType: "application/octet-stream",
  });

  // True once our statements all ran: a failure after that is the commit
  // itself, whose outcome is unknown.
  let reachedCommit = false;
  try {
    const result = await prisma.$transaction(async (transaction) => {
      await lockDraftAt(transaction, ctx, input.draftId, input.expectedRevision);
      checkLimits(await liveSizes(transaction, ctx, input.draftId), [input.file]);
      await transaction.draftAttachment.create({
        data: {
          id: file.id,
          draftId: input.draftId,
          filename: file.filename,
          declaredContentType: file.declaredContentType,
          sizeBytes: file.sizeBytes,
          sha256: file.sha256,
          bucket: configuredMailBucket("attachments"),
          objectKey: file.objectKey,
          clientUploadKey: input.clientUploadKey,
        },
      });
      const updated = await transaction.draft.update({
        where: { id: input.draftId },
        data: { revision: { increment: 1 }, lastAcknowledgedAt: new Date() },
        select: { revision: true },
      });
      await enqueueJob(transaction, ctx, {
        queue: "maintenance",
        type: "mail.check_draft_attachment",
        payload: { attachmentId: file.id },
        idempotencyKey: `check-draft-attachment:${file.id}`,
        maxAttempts: 20,
      });
      await appendAuditEvent(transaction, ctx, {
        action: "mail.draft.attachment.add",
        targetType: "draft",
        targetId: input.draftId,
        safeMetadata: { attachmentCount: 1 },
        recovery: { reversible: true },
      });
      const row = await transaction.draftAttachment.findFirstOrThrow({
        where: { id: file.id },
        select: draftAttachmentSelect,
      });
      reachedCommit = true;
      return {
        revision: updated.revision,
        attachments: [serializeDraftAttachment(row)],
        replayed: false,
      };
    });
    return result;
  } catch (error) {
    if (!reachedCommit) {
      // Rolled back for certain: nothing refers to these bytes.
      await deleteMailObject({ bucket: "attachments", key: file.objectKey }).catch(() => undefined);
      if (isUniqueViolation(error)) {
        // The same upload, retried at the same moment, won the race.
        const winner = await replayUpload(ctx, input.draftId, input.clientUploadKey);
        if (winner) return winner;
      }
      throw error;
    }
    // The commit's answer was lost. Ask the database what happened.
    const recorded = await prisma.draftAttachment
      .findFirst({ where: { id: file.id }, select: draftAttachmentSelect })
      .catch(() => null);
    if (recorded) {
      const now = await prisma.draft
        .findFirst({ where: { id: input.draftId }, select: { revision: true } })
        .catch(() => null);
      return { revision: now?.revision ?? 0, attachments: [serializeDraftAttachment(recorded)], replayed: true };
    }
    throw new DraftAttachmentError("UPLOAD_UNCONFIRMED");
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "P2002"
  );
}

/** Removes a file from a draft. The stored copy is deleted by the worker. */
export async function detachDraftAttachment(ctx: RequestContext, input: {
  draftId: string;
  attachmentId: string;
  expectedRevision: number;
}) {
  if (!UUID.test(input.draftId) || !UUID.test(input.attachmentId)) {
    throw new DraftAttachmentError("ATTACHMENT_NOT_FOUND");
  }
  return prisma.$transaction(async (transaction) => {
    await lockDraftAt(transaction, ctx, input.draftId, input.expectedRevision);
    const detached = await transaction.draftAttachment.updateMany({
      where: {
        id: input.attachmentId,
        draftId: input.draftId,
        state: { in: [...LIVE_STATES] },
      },
      data: { state: "DETACHED" },
    });
    if (detached.count !== 1) throw new DraftAttachmentError("ATTACHMENT_NOT_FOUND");
    const updated = await transaction.draft.update({
      where: { id: input.draftId },
      data: { revision: { increment: 1 }, lastAcknowledgedAt: new Date() },
      select: { revision: true },
    });
    await enqueueJob(transaction, ctx, {
      queue: "maintenance",
      type: "mail.delete_draft_attachment_object",
      payload: { attachmentId: input.attachmentId },
      idempotencyKey: `delete-draft-attachment:${input.attachmentId}`,
      maxAttempts: 20,
    });
    await appendAuditEvent(transaction, ctx, {
      action: "mail.draft.attachment.remove",
      targetType: "draft_attachment",
      targetId: input.attachmentId,
      recovery: { reversible: false },
    });
    return { revision: updated.revision };
  });
}

export async function listDraftAttachments(ctx: RequestContext, draftId: string) {
  const rows = await prisma.draftAttachment.findMany({
    where: { draftId, state: { in: [...LIVE_STATES] } },
    select: draftAttachmentSelect,
    orderBy: { createdAt: "asc" },
  });
  return rows.map(serializeDraftAttachment);
}

/**
 * Worker: checks one quarantined file. Its size and checksum must match what
 * was uploaded; then its type is detected and it is scanned. A scanner that
 * can't answer leaves it waiting (fail closed); it is retried.
 */
export async function checkDraftAttachment(ctx: RequestContext, input: {
  attachmentId: string;
  scanner?: AttachmentScanner;
  now?: Date;
}) {
  const row = await prisma.draftAttachment.findFirst({
    where: { id: input.attachmentId },
  });
  if (!row || row.state !== "CHECKING") return { outcome: "skipped" as const };

  let bytes: Uint8Array;
  try {
    bytes = await readMailObject({ bucket: "attachments", key: row.objectKey });
  } catch {
    throw new WorkerJobError("TRANSIENT", "DRAFT_ATTACHMENT_READ_FAILED");
  }
  const reject = async (reason: string) => {
    await prisma.draftAttachment.updateMany({
      where: { id: row.id, state: "CHECKING" },
      data: { state: "REJECTED", rejectReason: reason, checkedAt: input.now ?? new Date() },
    });
    return { outcome: "rejected" as const, reason };
  };
  if (BigInt(bytes.byteLength) !== row.sizeBytes) return reject("SIZE_MISMATCH");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== row.sha256) return reject("CHECKSUM_MISMATCH");

  const detectedContentType = detectContentType(bytes);
  const scan = await (input.scanner ?? createConfiguredAttachmentScanner()).scan(bytes);
  if (scan.status === "INFECTED") {
    await prisma.draftAttachment.updateMany({
      where: { id: row.id, state: "CHECKING" },
      data: {
        state: "REJECTED",
        scanStatus: "INFECTED",
        rejectReason: "MALWARE_DETECTED",
        detectedContentType,
        checkedAt: input.now ?? new Date(),
      },
    });
    return { outcome: "rejected" as const, reason: "MALWARE_DETECTED" };
  }
  // A configured scanner that can't answer leaves the file waiting; with no
  // scanner configured it is ready, recorded as not scanned.
  if (scan.status !== "CLEAN" && scan.status !== "UNSCANNED") {
    throw new WorkerJobError("TRANSIENT", scan.detailCode);
  }
  await prisma.draftAttachment.updateMany({
    where: { id: row.id, state: "CHECKING" },
    data: {
      state: "READY",
      scanStatus: scan.status,
      detectedContentType,
      checkedAt: input.now ?? new Date(),
    },
  });
  return { outcome: "ready" as const };
}

/** Worker: deletes the stored copy of a removed file. Idempotent. */
export async function deleteDetachedDraftAttachment(ctx: RequestContext, input: {
  attachmentId: string;
}) {
  const row = await prisma.draftAttachment.findFirst({
    where: { id: input.attachmentId },
    select: { state: true, objectKey: true },
  });
  if (!row || row.state !== "DETACHED") return { deleted: false };
  await deleteMailObject({ bucket: "attachments", key: row.objectKey });
  return { deleted: true };
}

/** A received or sent file copied into a forward's quarantine, not yet recorded. */
export type ForwardedFile = {
  id: string;
  filename: string;
  declaredContentType: string;
  sizeBytes: bigint;
  sha256: string;
  objectKey: string;
};

/**
 * Copies a message's files for a forward of it, inside storage: the bytes
 * never pass through the browser or the app. Files that failed their scan,
 * look risky, aren't stored, or don't fit the draft limits are left out and
 * counted. The copies land in the draft's quarantine; the caller records
 * them and each is checked again like an upload before it can be sent.
 */
export async function copyForwardedAttachments(ctx: RequestContext, input: {
  draftId: string;
  messageId: string;
}): Promise<{ files: ForwardedFile[]; skipped: number }> {
  const rows = await prisma.messageAttachment.findMany({
    where: { messageId: input.messageId },
    select: {
      id: true,
      filename: true,
      declaredContentType: true,
      detectedContentType: true,
      sizeBytes: true,
      sha256: true,
      scanStatus: true,
      riskReasons: true,
      storageObject: {
        select: { bucket: true, objectKey: true, state: true, sha256: true, sizeBytes: true },
      },
    },
    orderBy: [{ partOrdinal: "asc" }, { createdAt: "asc" }],
  });
  const chosen: Array<{ row: (typeof rows)[number]; size: bigint; sha256: string }> = [];
  let total = 0;
  for (const row of rows) {
    const stored = row.storageObject;
    const size = row.sizeBytes ?? stored?.sizeBytes ?? null;
    const sha256 = row.sha256 ?? stored?.sha256 ?? null;
    if (
      !stored ||
      (stored.state !== "AVAILABLE" && stored.state !== "AVAILABLE_UNVERIFIED") ||
      size === null ||
      size <= BigInt(0) ||
      !sha256 ||
      row.scanStatus === "INFECTED" ||
      attachmentRisks(row).length > 0 ||
      chosen.length >= MAX_DRAFT_ATTACHMENTS ||
      size > BigInt(MAX_ATTACHMENT_BYTES) ||
      total + Number(size) > MAX_TOTAL_ATTACHMENT_BYTES
    ) {
      continue;
    }
    total += Number(size);
    chosen.push({ row, size, sha256 });
  }
  const files: ForwardedFile[] = [];
  try {
    for (const { row, size, sha256 } of chosen) {
      const id = crypto.randomUUID();
      const objectKey = `quarantine/drafts/${input.draftId}/${id}`;
      await copyMailObject({
        sourceBucket: row.storageObject!.bucket,
        sourceKey: row.storageObject!.objectKey,
        bucket: "attachments",
        key: objectKey,
      });
      files.push({
        id,
        filename: cleanFilename(row.filename),
        declaredContentType: (
          row.detectedContentType ??
          row.declaredContentType ??
          "application/octet-stream"
        ).slice(0, 255),
        sizeBytes: size,
        sha256,
        objectKey,
      });
    }
  } catch (error) {
    await deleteForwardedCopies(files);
    throw error;
  }
  return { files, skipped: rows.length - files.length };
}

/** Records copied files on a new forward, in its creating transaction. */
export async function recordForwardedAttachments(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  input: { draftId: string; files: ForwardedFile[] },
) {
  if (input.files.length === 0) return;
  await transaction.draftAttachment.createMany({
    data: input.files.map((file) => ({
      id: file.id,
      draftId: input.draftId,
      filename: file.filename,
      declaredContentType: file.declaredContentType,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
      bucket: configuredMailBucket("attachments"),
      objectKey: file.objectKey,
    })),
  });
  for (const file of input.files) {
    await enqueueJob(transaction, ctx, {
      queue: "maintenance",
      type: "mail.check_draft_attachment",
      payload: { attachmentId: file.id },
      idempotencyKey: `check-draft-attachment:${file.id}`,
      maxAttempts: 20,
    });
  }
  await appendAuditEvent(transaction, ctx, {
    action: "mail.draft.attachment.add",
    targetType: "draft",
    targetId: input.draftId,
    safeMetadata: { attachmentCount: input.files.length },
    recovery: { reversible: true },
  });
}

/** Removes copies a forward made when its draft was never recorded. */
export async function deleteForwardedCopies(files: ForwardedFile[]) {
  for (const file of files) {
    await deleteMailObject({ bucket: "attachments", key: file.objectKey }).catch(() => undefined);
  }
}
