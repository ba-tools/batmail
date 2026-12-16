import { prisma } from "@/platform/db/prisma";
import type { RequestContext } from "@/platform/context";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import { attachmentRisks } from "@/modules/mailbox";

/**
 * A received or sent file the owner may download: passed by the scanner,
 * or not scanned because none is configured, in a message one of
 * its mailboxes still holds, with its stored copy available.
 */
export async function findDownloadableAttachment(ctx: RequestContext, attachmentId: string) {
  const attachment = await prisma.messageAttachment.findFirst({
    where: {
      id: attachmentId,
      scanStatus: { in: ["CLEAN", "UNSCANNED"] },
      message: {
        status: "READY",
        mailboxItems: { some: { purgedAt: null } },
      },
      storageObject: { state: "AVAILABLE" },
    },
    select: {
      id: true,
      messageId: true,
      filename: true,
      riskReasons: true,
      storageObject: { select: { objectKey: true } },
    },
  });
  if (!attachment?.storageObject) return null;
  return {
    id: attachment.id,
    messageId: attachment.messageId,
    filename: attachment.filename,
    objectKey: attachment.storageObject.objectKey,
    risks: attachmentRisks(attachment),
  };
}

/** A risky file downloaded after "I understand the risk": who and which. */
export async function auditRiskyDownload(ctx: RequestContext, input: {
  attachmentId: string;
}) {
  await appendAuditEvent(prisma, ctx, {
    action: "mail.attachment.download_risky",
    targetType: "message_attachment",
    targetId: input.attachmentId,
    safeMetadata: { attachmentCount: 1 },
  });
}
