import { prisma } from "@/platform/db/prisma";

/**
 * Where a message's raw original is stored, while a mailbox still holds a
 * live copy of it; null otherwise.
 */
export function findOriginalSource(messageId: string) {
  return prisma.storageObject.findFirst({
    where: {
      kind: "RAW_SOURCE",
      state: "AVAILABLE",
      message: {
        id: messageId,
        status: "READY",
        mailboxItems: { some: { purgedAt: null } },
      },
    },
    select: { objectKey: true },
  });
}
