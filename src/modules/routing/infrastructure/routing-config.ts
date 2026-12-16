import type { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { DELIVERING } from "@/modules/domains";
import type { RoutingConfig } from "@/modules/routing/domain/routing";

type Reader = Pick<Prisma.TransactionClient, "domain" | "account" | "addressAlias" | "routingRule">;

/**
 * A domain's routing as it stands: its addresses in use, aliases,
 * catch-all and rules in order. Null when the domain no longer delivers.
 */
export async function loadRoutingConfig(
  ctx: RequestContext,
  domainId: string,
  database: Reader = prisma,
): Promise<RoutingConfig | null> {
  const domain = await database.domain.findFirst({
    where: { id: domainId, lifecycle: { in: DELIVERING } },
    select: { name: true, catchAllAccountId: true },
  });
  if (!domain) return null;
  const [addresses, aliases, rules] = await Promise.all([
    database.account.findMany({
      where: { domainId, isActive: true, deletedAt: null, archivedAt: null },
      select: { id: true, emailAddress: true },
    }),
    database.addressAlias.findMany({
      where: { domainId },
      select: { emailAddress: true, accountId: true },
    }),
    database.routingRule.findMany({
      where: { domainId },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }],
      select: {
        id: true,
        enabled: true,
        matchRecipient: true,
        matchFrom: true,
        matchSubject: true,
        action: true,
        accountId: true,
        forwardTo: true,
        label: true,
        skipInbox: true,
      },
    }),
  ]);
  return {
    domainName: domain.name.toLowerCase(),
    addresses,
    aliases,
    catchAllAccountId: domain.catchAllAccountId,
    rules,
  };
}
