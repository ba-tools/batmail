import type { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { CloudflareDnsProvider } from "@/platform/email-providers/cloudflare/cloudflare-dns-provider";
import { DnsProviderError } from "@/platform/email-providers/dns-provider";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import { readVaultItem } from "@/platform/vault/infrastructure/vault-items";

export async function hasDnsTokens(database: Pick<Prisma.TransactionClient, "dnsToken"> = prisma) {
  return (await database.dnsToken.count()) > 0;
}

/** Cloudflare through each saved DNS token, the one checked last first. */
export async function savedDnsHosts(ctx: RequestContext) {
  const tokens = await prisma.dnsToken.findMany({
    orderBy: [{ checkedAt: "desc" }, { id: "asc" }],
    select: { vaultItemId: true },
  });
  const hosts: CloudflareDnsProvider[] = [];
  for (const { vaultItemId } of tokens) {
    try {
      const token = await readVaultItem(prisma, ctx, { id: vaultItemId, purpose: "DNS_HOST_CREDENTIAL" });
      hosts.push(new CloudflareDnsProvider(token, null));
    } catch {
      // One that can't be read is passed over: another may do.
      logPrivateError("dns_token_unreadable", { errorCode: "DNS_TOKEN_UNREADABLE" });
    }
  }
  return hosts;
}

/**
 * The first of several tokens that covers a domain. When none does, the one
 * whose answer says most: using it fails with that reason.
 */
export async function hostCovering(hosts: readonly CloudflareDnsProvider[], domainName: string) {
  if (hosts.length < 2) return hosts[0] ?? null;
  const failed = new Map<DnsProviderError["code"], CloudflareDnsProvider>();
  for (const host of hosts) {
    try {
      await host.checkAccess(domainName);
      return host;
    } catch (error) {
      const code = error instanceof DnsProviderError ? error.code : "TEMPORARY";
      if (!failed.has(code)) failed.set(code, host);
    }
  }
  // No answer from one of them: it may be the one, so don't ask for another.
  return failed.get("TEMPORARY") ?? failed.get("ZONE_NOT_FOUND") ?? hosts[0]!;
}
