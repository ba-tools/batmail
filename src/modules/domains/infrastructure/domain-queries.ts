import { prisma } from "@/platform/db/prisma";

/** Active, verified domains that receive or send: where a new address can go. */
export function listUsableDomains() {
  return prisma.domain.findMany({
    where: {
      lifecycle: "ACTIVE",
      verified: true,
      OR: [{ receivingEnabled: true }, { sendingEnabled: true }],
    },
    orderBy: { name: "asc" },
    select: { id: true, name: true, verified: true },
  });
}
