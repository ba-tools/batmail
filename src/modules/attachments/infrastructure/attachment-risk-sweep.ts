import { prisma } from "@/platform/db/prisma";
import type { RequestContext } from "@/platform/context";
import { readMailObject } from "@/platform/storage/mail-objects";
import { WorkerJobError } from "@/platform/jobs/domain/job-contracts";
import { assessAttachmentRisk } from "@/modules/attachments/domain/attachment-risk";

/**
 * Worker: runs the risky-file rules over stored files they haven't looked at
 * yet: files received before the rules ran, and files sent from the composer,
 * whose bytes the send path doesn't read. Until then the download route
 * judges such a file by its name. Idempotent; one batch per run.
 */
export async function assessUncheckedAttachments(ctx: RequestContext, input: {  limit: number }) {
  const rows = await prisma.messageAttachment.findMany({
    where: {
      riskCheckedAt: null,
      storageObject: { state: "AVAILABLE" },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: input.limit,
    select: { id: true, filename: true, storageObject: { select: { objectKey: true } } },
  });
  let checked = 0;
  for (const row of rows) {
    if (!row.storageObject) continue;
    let bytes: Uint8Array;
    try {
      bytes = await readMailObject({ bucket: "attachments", key: row.storageObject.objectKey });
    } catch {
      throw new WorkerJobError("TRANSIENT", "ATTACHMENT_READ_FAILED");
    }
    const updated = await prisma.messageAttachment.updateMany({
      where: { id: row.id, riskCheckedAt: null },
      data: {
        riskReasons: assessAttachmentRisk({ filename: row.filename, bytes }),
        riskCheckedAt: new Date(),
      },
    });
    checked += updated.count;
  }
  return { checked, more: rows.length === input.limit };
}
