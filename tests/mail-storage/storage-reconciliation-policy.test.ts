import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  draftAttachmentFindMany: vi.fn(async () => [] as Array<{ bucket: string; objectKey: string }>),
  storageFindMany: vi.fn(),
  storageUpdate: vi.fn(),
  attachmentUpdate: vi.fn(),
  transaction: vi.fn(),
  auditCreateMany: vi.fn(),
  readMailObject: vi.fn(),
  listMailObjects: vi.fn(),
  deleteMailObject: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    storageObject: {
      findMany: mocks.storageFindMany,
      updateMany: mocks.storageUpdate,
    },
    messageAttachment: { update: mocks.attachmentUpdate },
    draftAttachment: { findMany: mocks.draftAttachmentFindMany },
    $transaction: mocks.transaction,
  },
}));

vi.mock("@/platform/storage/mail-objects", () => ({
  configuredMailBucket: (bucket: string) => `mail-${bucket}`,
  readMailObject: mocks.readMailObject,
  listMailObjects: mocks.listMailObjects,
  deleteMailObject: mocks.deleteMailObject,
}));

import { reconcileMailStorage } from "@/modules/mail-storage/infrastructure/storage-reconciliation";
import { testContext } from "../support/context";

const ctx = testContext();

const manifest = {
  id: "storage-a",
  bucket: "mail-bodies",
  objectKey: "messages/a/body.html",
  sha256: null,
  attachmentId: null,
};

describe("storage verification policy", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.transaction.mockImplementation(async (callback) =>
      callback({ auditEvent: { createMany: mocks.auditCreateMany } }),
    );
    mocks.readMailObject.mockResolvedValue(new TextEncoder().encode("body"));
    mocks.storageUpdate.mockResolvedValue({ count: 1 });
    mocks.auditCreateMany.mockResolvedValue({ count: 1 });
  });

  it("checks the oldest bounded batch without listing whole buckets", async () => {
    mocks.storageFindMany.mockResolvedValue([manifest]);

    const result = await reconcileMailStorage(ctx, {
      mode: "BATCH",
      limit: 10,
    });

    expect(result.checked).toBe(1);
    expect(mocks.storageFindMany).toHaveBeenCalledOnce();
    expect(mocks.storageFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [
          { lastVerifiedAt: { sort: "asc", nulls: "first" } },
          { stagedAt: "asc" },
        ],
        take: 10,
      }),
    );
    expect(mocks.listMailObjects).not.toHaveBeenCalled();
    expect(mocks.deleteMailObject).not.toHaveBeenCalled();
  });

  it("performs bucket enumeration only for a full verification", async () => {
    mocks.storageFindMany
      .mockResolvedValueOnce([manifest])
      .mockResolvedValueOnce([
        { bucket: manifest.bucket, objectKey: manifest.objectKey },
      ]);
    mocks.listMailObjects.mockResolvedValue([]);

    await reconcileMailStorage(ctx, {
      mode: "FULL",
    });

    expect(mocks.listMailObjects).toHaveBeenCalledTimes(2);
    expect(mocks.listMailObjects).toHaveBeenCalledWith("bodies", "");
    expect(mocks.listMailObjects).toHaveBeenCalledWith("attachments", "");
  });

  it("never repairs orphans from an incomplete batch", async () => {
    await expect(
      reconcileMailStorage(ctx, {
        mode: "BATCH",
        repairOrphans: true,
      }),
    ).rejects.toThrow("STORAGE_REPAIR_REQUIRES_FULL_SCAN");
  });
  it("marks a missing file MISSING and a changed one as a checksum mismatch", async () => {
    const changed = { ...manifest, id: "storage-b", objectKey: "messages/b/raw.eml", sha256: "0".repeat(64) };
    const missing = { ...manifest, id: "storage-c", objectKey: "messages/c/raw.eml" };
    mocks.storageFindMany.mockResolvedValue([changed, missing]);
    mocks.readMailObject.mockImplementation(async ({ key }: { key: string }) => {
      if (key === missing.objectKey) throw Object.assign(new Error("gone"), { name: "NoSuchKey" });
      return new TextEncoder().encode("different bytes");
    });

    const result = await reconcileMailStorage(ctx, { mode: "BATCH" });
    expect(result).toMatchObject({ checked: 2, verified: 0, missing: 1, checksumMismatch: 1 });
    expect(mocks.storageUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "storage-b" }),
        data: expect.objectContaining({ state: "ERROR", lastErrorCode: "CHECKSUM_MISMATCH" }),
      }),
    );
    expect(mocks.storageUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "storage-c" }),
        data: expect.objectContaining({ state: "MISSING", lastErrorCode: "OBJECT_MISSING" }),
      }),
    );
  });

  it("removes only orphans past the 24-hour grace, and only when repair is asked for", async () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 60 * 60 * 1000);
    const listing = [
      { key: manifest.objectKey, lastModified: hoursAgo(100) },
      // Explained by a draft's file in quarantine.
      { key: "drafts/d/upload", lastModified: hoursAgo(100) },
      { key: "orphans/old", lastModified: hoursAgo(25) },
      { key: "orphans/edge", lastModified: hoursAgo(24) },
      // Could still be a write that hasn't committed its row yet.
      { key: "orphans/young", lastModified: hoursAgo(23) },
      { key: "orphans/undated", lastModified: null },
    ];
    const prepare = () => {
      mocks.storageFindMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ bucket: manifest.bucket, objectKey: manifest.objectKey }]);
      mocks.draftAttachmentFindMany.mockResolvedValue([{ bucket: "mail-bodies", objectKey: "drafts/d/upload" }]);
      mocks.listMailObjects.mockImplementation(async (bucket: string) => (bucket === "bodies" ? listing : []));
    };

    prepare();
    const report = await reconcileMailStorage(ctx, { mode: "FULL", now });
    expect(report).toMatchObject({ unexplainedOrphans: 4, removedOrphans: 0 });
    expect(mocks.deleteMailObject).not.toHaveBeenCalled();

    prepare();
    const repaired = await reconcileMailStorage(ctx, { mode: "FULL", repairOrphans: true, now });
    expect(repaired).toMatchObject({ unexplainedOrphans: 2, removedOrphans: 2 });
    expect(mocks.deleteMailObject.mock.calls.map(([object]) => object.key).sort()).toEqual([
      "orphans/edge",
      "orphans/old",
    ]);
  });
});
