import crypto from "node:crypto";
import type { RequestContext } from "@/platform/context";
import {
  configuredMailBucket,
  deleteMailObject,
  listMailObjects,
  readMailObject,
  type MailStorageBucket,
} from "@/platform/storage/mail-objects";
import { prisma } from "@/platform/db/prisma";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";

const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

function checksum(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function storageBucket(value: string): MailStorageBucket {
  if (value === configuredMailBucket("bodies")) return "bodies";
  if (value === configuredMailBucket("attachments")) return "attachments";
  throw new Error("STORAGE_BUCKET_UNKNOWN");
}

export interface StorageReconciliationResult {
  checked: number;
  verified: number;
  missing: number;
  checksumMismatch: number;
  unexplainedOrphans: number;
  removedOrphans: number;
}

export async function reconcileMailStorage(ctx: RequestContext, input: {
  repairOrphans?: boolean;
  mode?: "BATCH" | "FULL";
  limit?: number;
  now?: Date;
}): Promise<StorageReconciliationResult> {
  const now = input.now ?? new Date();
  const mode = input.mode ?? "FULL";
  const limit = input.limit ?? 25;
  if (mode === "BATCH" && input.repairOrphans) {
    throw new Error("STORAGE_REPAIR_REQUIRES_FULL_SCAN");
  }
  const result: StorageReconciliationResult = {
    checked: 0,
    verified: 0,
    missing: 0,
    checksumMismatch: 0,
    unexplainedOrphans: 0,
    removedOrphans: 0,
  };
  const manifests = await prisma.storageObject.findMany({
    where: {
      state: { notIn: ["DELETED", "DELETE_PENDING"] },
    },
    select: {
      id: true,
      bucket: true,
      objectKey: true,
      sha256: true,
      attachmentId: true,
    },
    orderBy: [
      { lastVerifiedAt: { sort: "asc", nulls: "first" } },
      { stagedAt: "asc" },
    ],
    take: mode === "BATCH" ? limit : undefined,
  });

  // A purge requested while a file is being read wins: its state is never
  // set back, or the purge job could never finish.
  const stillKept = { state: { notIn: ["DELETED" as const, "DELETE_PENDING" as const] } };
  for (const manifest of manifests) {
    result.checked += 1;
    try {
      const bytes = await readMailObject({
        bucket: storageBucket(manifest.bucket),
        key: manifest.objectKey,
      });
      const actualChecksum = checksum(bytes);
      if (manifest.sha256 && manifest.sha256 !== actualChecksum) {
        result.checksumMismatch += 1;
        await prisma.storageObject.updateMany({
          where: { id: manifest.id, ...stillKept },
          data: {
            state: "ERROR",
            lastVerifiedAt: now,
            lastErrorCode: "CHECKSUM_MISMATCH",
          },
        });
        continue;
      }
      const kept = await prisma.storageObject.updateMany({
        where: { id: manifest.id, ...stillKept },
        data: {
          state: "AVAILABLE",
          sha256: actualChecksum,
          sizeBytes: BigInt(bytes.byteLength),
          lastVerifiedAt: now,
          lastErrorCode: null,
        },
      });
      // Purged meanwhile: its attachment row is a tombstone now.
      if (manifest.attachmentId && kept.count > 0) {
        await prisma.messageAttachment.update({
          where: { id: manifest.attachmentId },
          data: {
            sha256: actualChecksum,
            sizeBytes: BigInt(bytes.byteLength),
          },
        });
      }
      result.verified += 1;
    } catch (error) {
      const code =
        error instanceof Error && error.name === "NoSuchKey"
          ? "OBJECT_MISSING"
          : error instanceof Error && error.message.includes("not exist")
            ? "OBJECT_MISSING"
            : "OBJECT_READ_FAILED";
      if (code === "OBJECT_MISSING") result.missing += 1;
      await prisma.storageObject.updateMany({
        where: { id: manifest.id, ...stillKept },
        data: {
          state: code === "OBJECT_MISSING" ? "MISSING" : "ERROR",
          lastVerifiedAt: now,
          lastErrorCode: code,
        },
      });
    }
  }

  if (mode === "FULL") {
    const allManifestKeys = new Set(
      (
        await prisma.storageObject.findMany({
          where: { state: { not: "DELETED" } },
          select: { bucket: true, objectKey: true },
        })
      ).map((manifest) => `${manifest.bucket}:${manifest.objectKey}`),
    );
    // Composer files in quarantine are explained by their draft rows; a
    // removed one is deleted by its own job.
    for (const upload of await prisma.draftAttachment.findMany({
      where: { state: { not: "DETACHED" } },
      select: { bucket: true, objectKey: true },
    })) {
      allManifestKeys.add(`${upload.bucket}:${upload.objectKey}`);
    }
    for (const bucket of ["bodies", "attachments"] as const) {
      // Only full verification scans the complete buckets for unexplained
      // objects, including older keys without the canonical prefix.
      for (const object of await listMailObjects(bucket, "")) {
        const identity = `${configuredMailBucket(bucket)}:${object.key}`;
        if (allManifestKeys.has(identity)) continue;
        const oldEnough =
          object.lastModified !== null &&
          now.getTime() - object.lastModified.getTime() >= ORPHAN_GRACE_MS;
        if (input.repairOrphans && oldEnough) {
          await deleteMailObject({ bucket, key: object.key });
          result.removedOrphans += 1;
        } else {
          result.unexplainedOrphans += 1;
        }
      }
    }
  }

  await prisma.$transaction(async (transaction) => {
    await appendAuditEvent(transaction, ctx, {
      action: "mail.storage.reconcile",
      targetType: "install",
      targetId: null,
      reasonCode: mode === "FULL" ? "FULL_SCAN" : "BOUNDED_BATCH",
      safeMetadata: {
        requestedCount: result.checked,
        affectedCount:
          result.verified + result.missing + result.checksumMismatch,
      },
    });
  });
  return result;
}
