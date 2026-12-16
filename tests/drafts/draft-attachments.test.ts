import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  draftFindFirst: vi.fn(),
  attachmentFindMany: vi.fn(),
  attachmentFindFirst: vi.fn(),
  attachmentUpdateMany: vi.fn(),
  transaction: vi.fn(),
  tx: {
    queryRaw: vi.fn(),
    attachmentFindMany: vi.fn(),
    attachmentCreate: vi.fn(),
    attachmentFindFirstOrThrow: vi.fn(),
    attachmentUpdateMany: vi.fn(),
    draftUpdate: vi.fn(),
    draftFindFirst: vi.fn(),
    jobCreate: vi.fn(),
    auditCreateMany: vi.fn(),
  },
  putMailObject: vi.fn(),
  deleteMailObject: vi.fn(),
  readMailObject: vi.fn(),
  enqueueJob: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    draft: { findFirst: mocks.draftFindFirst },
    draftAttachment: {
      findMany: mocks.attachmentFindMany,
      findFirst: mocks.attachmentFindFirst,
      updateMany: mocks.attachmentUpdateMany,
    },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/platform/storage/mail-objects", () => ({
  configuredMailBucket: (bucket: string) => `mail-${bucket}`,
  putMailObject: mocks.putMailObject,
  deleteMailObject: mocks.deleteMailObject,
  readMailObject: mocks.readMailObject,
}));
vi.mock("@/platform/jobs/infrastructure/job-queue", () => ({
  enqueueJob: mocks.enqueueJob,
}));

import {
  checkDraftAttachment,
  cleanFilename,
  deleteDetachedDraftAttachment,
  detachDraftAttachment,
  DraftAttachmentError,
  storeDraftAttachments,
} from "@/modules/drafts/infrastructure/draft-attachments";
import { testContext } from "../support/context";

const ctx = testContext();

const draftId = "01984d40-67d0-7bd1-bb56-34c144230501";
const attachmentId = "01984d40-67d0-7bd1-bb56-34c144230701";
const file = (bytes: number, name = "notes.pdf") => ({
  filename: name,
  contentType: "application/pdf",
  bytes: new Uint8Array(bytes).fill(7),
});
const store = (one: ReturnType<typeof file>, key = "upload-key-1", expectedRevision = 3) =>
  storeDraftAttachments(ctx, {
    draftId,
    file: one,
    expectedRevision,
    clientUploadKey: key,
  });

describe("composer uploads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // No earlier upload with this key, unless a test says so.
    mocks.attachmentFindFirst.mockResolvedValue(null);
    mocks.draftFindFirst.mockResolvedValue({ id: draftId, revision: 3 });
    mocks.attachmentFindMany.mockResolvedValue([]);
    mocks.putMailObject.mockResolvedValue(undefined);
    mocks.deleteMailObject.mockResolvedValue(undefined);
    mocks.tx.queryRaw.mockResolvedValue([{ revision: 3 }]);
    mocks.tx.attachmentFindMany.mockResolvedValue([]);
    mocks.tx.attachmentFindFirstOrThrow.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      filename: "notes.pdf",
      declaredContentType: "application/pdf",
      detectedContentType: null,
      sizeBytes: BigInt(1024),
      state: "CHECKING",
      scanStatus: "PENDING",
      rejectReason: null,
      clientUploadKey: "upload-key-1",
    }));
    mocks.tx.draftUpdate.mockResolvedValue({ revision: 4 });
    mocks.transaction.mockImplementation(async (work) =>
      work({
        $queryRaw: mocks.tx.queryRaw,
        draft: { update: mocks.tx.draftUpdate, findFirst: mocks.tx.draftFindFirst },
        draftAttachment: {
          findMany: mocks.tx.attachmentFindMany,
          create: mocks.tx.attachmentCreate,
          updateMany: mocks.tx.attachmentUpdateMany,
          findFirstOrThrow: mocks.tx.attachmentFindFirstOrThrow,
        },
        auditEvent: { createMany: mocks.tx.auditCreateMany },
      }),
    );
  });

  it("enforces Mailflare's limits before storing anything", async () => {
    await expect(store(file(25_000_001))).rejects.toMatchObject({ code: "ATTACHMENT_TOO_LARGE" });
    await expect(store(file(0))).rejects.toMatchObject({ code: "EMPTY_ATTACHMENT" });
    // Counted together with what the draft already has.
    mocks.attachmentFindMany.mockResolvedValue(
      Array.from({ length: 10 }, () => ({ sizeBytes: BigInt(10) })),
    );
    await expect(store(file(10))).rejects.toMatchObject({ code: "TOO_MANY_ATTACHMENTS" });
    mocks.attachmentFindMany.mockResolvedValue([{ sizeBytes: BigInt(20_000_000) }]);
    await expect(store(file(5_000_001))).rejects.toMatchObject({ code: "ATTACHMENTS_TOO_LARGE" });
    expect(mocks.putMailObject).not.toHaveBeenCalled();
  });

  it("refuses an unknown draft, a malformed id or key", async () => {
    mocks.draftFindFirst.mockResolvedValue(null);
    await expect(store(file(10))).rejects.toBeInstanceOf(DraftAttachmentError);
    await expect(
      storeDraftAttachments(ctx, { draftId: "x'; drop", file: file(1), expectedRevision: 1, clientUploadKey: "upload-key-1" }),
    ).rejects.toMatchObject({ code: "DRAFT_NOT_FOUND" });
    await expect(store(file(1), "bad key!")).rejects.toMatchObject({ code: "INVALID_UPLOAD_KEY" });
    expect(mocks.draftFindFirst.mock.calls[0][0].where).toMatchObject({ status: "ACTIVE" });
  });

  it("stores in quarantine, then records, stages a check and audits in one transaction", async () => {
    const result = await store(file(1024));
    const put = mocks.putMailObject.mock.calls[0][0];
    expect(put.bucket).toBe("attachments");
    expect(put.key).toMatch(new RegExp(`^quarantine/drafts/${draftId}/[0-9a-f-]{36}$`));
    const created = mocks.tx.attachmentCreate.mock.calls[0][0].data;
    expect(created).toMatchObject({
      draftId,
      filename: "notes.pdf",
      sizeBytes: BigInt(1024),
      sha256: crypto.createHash("sha256").update(new Uint8Array(1024).fill(7)).digest("hex"),
      objectKey: put.key,
      clientUploadKey: "upload-key-1",
    });
    expect(mocks.enqueueJob.mock.calls[0][1]).toBe(ctx);
    expect(mocks.enqueueJob.mock.calls[0][2]).toMatchObject({
      type: "mail.check_draft_attachment",
      payload: { attachmentId: created.id },
    });
    // The audit names the change, not the file.
    const audit = JSON.stringify(mocks.tx.auditCreateMany.mock.calls);
    expect(audit).toContain("mail.draft.attachment.add");
    expect(audit).not.toContain("notes.pdf");
    expect(result).toMatchObject({ revision: 4, replayed: false });
  });

  it("refuses an upload against a draft another tab has changed", async () => {
    mocks.draftFindFirst.mockResolvedValue({ id: draftId, revision: 5 });
    await expect(store(file(10))).rejects.toMatchObject({ code: "DRAFT_REVISION_CONFLICT" });
    expect(mocks.putMailObject).not.toHaveBeenCalled();
    // Also when it changes between the check and the lock.
    mocks.draftFindFirst.mockResolvedValue({ id: draftId, revision: 3 });
    mocks.tx.queryRaw.mockResolvedValue([{ revision: 4 }]);
    await expect(store(file(10))).rejects.toMatchObject({ code: "DRAFT_REVISION_CONFLICT" });
    expect(mocks.tx.attachmentCreate).not.toHaveBeenCalled();
    expect(mocks.deleteMailObject).toHaveBeenCalledTimes(1);
  });

  it("a retry with the same key returns the file already stored", async () => {
    mocks.attachmentFindFirst.mockResolvedValue({
      id: attachmentId,
      filename: "notes.pdf",
      declaredContentType: "application/pdf",
      detectedContentType: null,
      sizeBytes: BigInt(1024),
      state: "CHECKING",
      scanStatus: "PENDING",
      rejectReason: null,
      clientUploadKey: "upload-key-1",
    });
    mocks.draftFindFirst.mockResolvedValue({ revision: 4 });
    const result = await store(file(1024), "upload-key-1", 3);
    expect(result).toMatchObject({ replayed: true, revision: 4, attachments: [{ id: attachmentId }] });
    expect(mocks.putMailObject).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("two identical uploads racing store one file", async () => {
    mocks.transaction.mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }));
    // The other request's row, found after the conflict.
    mocks.attachmentFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: attachmentId,
      filename: "notes.pdf",
      declaredContentType: "application/pdf",
      detectedContentType: null,
      sizeBytes: BigInt(10),
      state: "CHECKING",
      scanStatus: "PENDING",
      rejectReason: null,
      clientUploadKey: "upload-key-1",
    });
    const result = await store(file(10));
    expect(result.attachments[0].id).toBe(attachmentId);
    // Our copy was never recorded, so it is removed.
    expect(mocks.deleteMailObject).toHaveBeenCalledTimes(1);
  });

  it("deletes stored bytes only when the transaction certainly rolled back", async () => {
    mocks.tx.queryRaw.mockResolvedValue([]);
    await expect(store(file(10))).rejects.toMatchObject({ code: "DRAFT_NOT_FOUND" });
    expect(mocks.deleteMailObject).toHaveBeenCalledWith({
      bucket: "attachments",
      key: mocks.putMailObject.mock.calls[0][0].key,
    });
  });

  it("keeps the bytes when the commit's answer is lost", async () => {
    // Every statement ran; then the commit acknowledgement never came.
    mocks.transaction.mockImplementationOnce(async (work) => {
      await work({
        $queryRaw: mocks.tx.queryRaw,
        draft: { update: mocks.tx.draftUpdate },
        draftAttachment: {
          findMany: mocks.tx.attachmentFindMany,
          create: mocks.tx.attachmentCreate,
          findFirstOrThrow: mocks.tx.attachmentFindFirstOrThrow,
        },
        auditEvent: { createMany: mocks.tx.auditCreateMany },
      });
      throw new Error("connection lost during COMMIT");
    });
    // The database did record it.
    mocks.attachmentFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: attachmentId,
      filename: "notes.pdf",
      declaredContentType: "application/pdf",
      detectedContentType: null,
      sizeBytes: BigInt(10),
      state: "CHECKING",
      scanStatus: "PENDING",
      rejectReason: null,
      clientUploadKey: "upload-key-1",
    });
    const recorded = await store(file(10));
    expect(recorded.replayed).toBe(true);
    expect(mocks.deleteMailObject).not.toHaveBeenCalled();

    // When the database can't confirm it either, the bytes still stay.
    mocks.transaction.mockImplementationOnce(async (work) => {
      await work({
        $queryRaw: mocks.tx.queryRaw,
        draft: { update: mocks.tx.draftUpdate },
        draftAttachment: {
          findMany: mocks.tx.attachmentFindMany,
          create: mocks.tx.attachmentCreate,
          findFirstOrThrow: mocks.tx.attachmentFindFirstOrThrow,
        },
        auditEvent: { createMany: mocks.tx.auditCreateMany },
      });
      throw new Error("connection lost during COMMIT");
    });
    mocks.attachmentFindFirst.mockResolvedValue(null);
    await expect(store(file(10), "upload-key-2")).rejects.toMatchObject({ code: "UPLOAD_UNCONFIRMED" });
    expect(mocks.deleteMailObject).not.toHaveBeenCalled();
  });

  it("removes a file through a job, only at the revision the composer saw", async () => {
    mocks.tx.attachmentUpdateMany.mockResolvedValue({ count: 1 });
    await detachDraftAttachment(ctx, { draftId, attachmentId, expectedRevision: 3 });
    expect(mocks.tx.attachmentUpdateMany.mock.calls[0][0]).toMatchObject({
      where: { id: attachmentId, draftId },
      data: { state: "DETACHED" },
    });
    expect(mocks.enqueueJob.mock.calls[0][1]).toBe(ctx);
    expect(mocks.enqueueJob.mock.calls[0][2]).toMatchObject({
      type: "mail.delete_draft_attachment_object",
    });
    mocks.tx.queryRaw.mockResolvedValue([{ revision: 6 }]);
    await expect(
      detachDraftAttachment(ctx, { draftId, attachmentId, expectedRevision: 3 }),
    ).rejects.toMatchObject({ code: "DRAFT_REVISION_CONFLICT" });
  });

  it("strips path parts and invisible characters from file names", () => {
    expect(cleanFilename("C:\\Users\\x\\report.pdf")).toBe("report.pdf");
    expect(cleanFilename("../../etc/passwd")).toBe("passwd");
    expect(cleanFilename("invoice\u202Etxt.exe")).toBe("invoicetxt.exe");
    expect(cleanFilename("   ")).toBe("attachment");
  });
});

describe("worker check of a quarantined file", () => {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 1, 2, 3]);
  const row = {
    id: attachmentId,
    state: "CHECKING",
    objectKey: "quarantine/drafts/d/a",
    sizeBytes: BigInt(bytes.byteLength),
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
  };
  const clean = { scan: vi.fn(async () => ({ status: "CLEAN" as const, detailCode: null })) };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.attachmentFindFirst.mockResolvedValue(row);
    mocks.readMailObject.mockResolvedValue(bytes);
  });

  it("marks a matching, clean file ready, with its detected type", async () => {
    const result = await checkDraftAttachment(ctx, { attachmentId, scanner: clean });
    expect(result.outcome).toBe("ready");
    expect(mocks.attachmentFindFirst.mock.calls[0][0].where).toEqual({ id: attachmentId });
    expect(mocks.attachmentUpdateMany.mock.calls[0][0]).toMatchObject({
      where: { id: attachmentId, state: "CHECKING" },
      data: { state: "READY", scanStatus: "CLEAN", detectedContentType: "application/pdf" },
    });
  });

  it("rejects a file whose stored bytes don't match the upload", async () => {
    mocks.readMailObject.mockResolvedValue(new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]));
    expect(await checkDraftAttachment(ctx, { attachmentId, scanner: clean })).toMatchObject({
      outcome: "rejected",
      reason: "CHECKSUM_MISMATCH",
    });
    mocks.readMailObject.mockResolvedValue(new Uint8Array(3));
    expect(await checkDraftAttachment(ctx, { attachmentId, scanner: clean })).toMatchObject({
      reason: "SIZE_MISMATCH",
    });
  });

  it("rejects an infected file", async () => {
    const infected = { scan: vi.fn(async () => ({ status: "INFECTED" as const, detailCode: "MALWARE_DETECTED" as const })) };
    expect(await checkDraftAttachment(ctx, { attachmentId, scanner: infected })).toMatchObject({
      outcome: "rejected",
      reason: "MALWARE_DETECTED",
    });
    expect(mocks.attachmentUpdateMany.mock.calls[0][0].data).toMatchObject({
      state: "REJECTED",
      scanStatus: "INFECTED",
    });
  });

  it("waits, and retries, while the scanner can't answer", async () => {
    const down = { scan: vi.fn(async () => ({ status: "ERROR" as const, detailCode: "SCANNER_UNAVAILABLE" as const })) };
    await expect(checkDraftAttachment(ctx, { attachmentId, scanner: down })).rejects.toMatchObject({
      category: "TRANSIENT",
    });
    expect(mocks.attachmentUpdateMany).not.toHaveBeenCalled();
  });

  it("leaves a removed or already-checked file alone", async () => {
    mocks.attachmentFindFirst.mockResolvedValue({ ...row, state: "DETACHED" });
    expect((await checkDraftAttachment(ctx, { attachmentId, scanner: clean })).outcome).toBe("skipped");
    expect(mocks.readMailObject).not.toHaveBeenCalled();
  });

  it("deletes the stored copy only once a file is removed", async () => {
    mocks.attachmentFindFirst.mockResolvedValue({ state: "READY", objectKey: "k" });
    expect(await deleteDetachedDraftAttachment(ctx, { attachmentId })).toEqual({ deleted: false });
    mocks.attachmentFindFirst.mockResolvedValue({ state: "DETACHED", objectKey: "k" });
    expect(await deleteDetachedDraftAttachment(ctx, { attachmentId })).toEqual({ deleted: true });
    expect(mocks.deleteMailObject).toHaveBeenCalledWith({ bucket: "attachments", key: "k" });
  });
});
