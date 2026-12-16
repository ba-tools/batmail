import type { NextRequest } from "next/server";
import { ownerDomainMutation } from "@/app/api/_lib/domain-routes";
import { listDnsTokens } from "@/modules/domains/infrastructure/dns-tokens";

export async function GET(request: NextRequest) {
  return ownerDomainMutation(request, "dns_token_list", () => listDnsTokens());
}
