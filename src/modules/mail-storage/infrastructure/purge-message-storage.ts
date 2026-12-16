import { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import {
  configuredMailBucket,
  deleteMailObject,
} from "@/platform/storage/mail-objects";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";

export async function purgeMessageStorage(ctx: RequestContext, input: {
  messageId: string;
}) {
  const message = await prisma.message.findFirst({
    where: {
      id: input.messageId,
      status: { in: ["PURGE_PENDING", "PURGED"] },
    },
    include: {
      storageObjects: {
        where: { state: { in: ["DELETE_PENDING", "DELETED"] } },
      },
    },
  });
  if (!message) throw new Error("PURGE_MESSAGE_NOT_FOUND");
  if (message.status === "PURGED") return;

  for (const object of message.storageObjects) {
    if (object.state === "DELETED") continue;
    const bucket =
      object.bucket === configuredMailBucket("bodies")
        ? "bodies"
        : object.bucket === configuredMailBucket("attachments")
          ? "attachments"
          : null;
    if (!bucket) throw new Error("PURGE_STORAGE_BUCKET_UNKNOWN");
    await deleteMailObject({ bucket, key: object.objectKey });
    await prisma.storageObject.update({
      where: { id: object.id },
      data: {
        state: "DELETED",
        deletedAt: new Date(),
        lastErrorCode: null,
      },
    });
  }

  await prisma.$transaction(async (transaction) => {
    const pending = await transaction.storageObject.count({
      where: {
        messageId: input.messageId,
        state: { not: "DELETED" },
      },
    });
    if (pending !== 0) throw new Error("PURGE_OBJECTS_REMAIN");
    // The content goes with the files: what stays is a tombstone
    // with the ids threading, dedupe and delivery history need.
    await transaction.message.update({
      where: { id: input.messageId },
      data: {
        status: "PURGED",
        purgedAt: new Date(),
        subject: null,
        textBody: null,
        headers: Prisma.DbNull,
        fromName: null,
        fromAddress: "",
      },
    });
    await transaction.messageRecipient.deleteMany({
      where: { messageId: input.messageId },
    });
    await transaction.messageAttachment.updateMany({
      where: { messageId: input.messageId },
      data: { filename: "attachment", contentId: null, declaredContentType: null, detectedContentType: null },
    });
    await appendAuditEvent(transaction, ctx, {
      action: "mail.purge.complete",
      targetType: "message",
      targetId: input.messageId,
      recovery: { reversible: false },
    });
  });
}
