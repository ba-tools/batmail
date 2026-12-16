import { prisma } from "@/platform/db/prisma";
import { ACTIVE_MAILBOX_ACCOUNT, ARCHIVED_MAILBOX_ACCOUNT } from "@/modules/domains";

/** The addresses in use, oldest first. Archived ones are history, not offered to write from. */
export function listActiveAddresses() {
  return prisma.account.findMany({
    where: { retiredAt: null, ...ACTIVE_MAILBOX_ACCOUNT },
    orderBy: { createdAt: "asc" },
  });
}

/** The archived addresses with their domain, for browsing history. */
export function listArchivedAddresses() {
  return prisma.account.findMany({
    where: { ...ARCHIVED_MAILBOX_ACCOUNT },
    select: {
      id: true,
      emailAddress: true,
      displayName: true,
      domain: { select: { id: true, name: true, lifecycle: true, archivedAt: true } },
    },
    orderBy: [{ domain: { name: "asc" } }, { emailAddress: "asc" }],
  });
}
