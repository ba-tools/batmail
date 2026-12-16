import type { NextRequest } from "next/server";
import { ownerDomainRoute } from "@/app/api/_lib/domain-owner-route";
import { activeDomainName } from "@/modules/domains/infrastructure/dns-tokens";
import { findDnsHost } from "@/modules/domains/infrastructure/record-lookup";

/** Where the domain's DNS is managed, when Batmail can change it there. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return ownerDomainRoute(request, params, "domain_dns_host_failed", null, async (_ctx, domainId) => ({
    host: await findDnsHost(await activeDomainName(domainId)),
  }));
}
