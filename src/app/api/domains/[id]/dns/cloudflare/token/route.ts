import type { NextRequest } from "next/server";
import { z } from "zod";
import { ownerDomainRoute } from "@/app/api/_lib/domain-owner-route";
import { addDnsToken } from "@/modules/domains/infrastructure/dns-tokens";

const schema = z
  .object({
    name: z.string().trim().min(1).max(80),
    token: z.string().trim().min(8).max(512),
  })
  .strict();

/** Keeps a Cloudflare token for changing DNS, once it is known to cover this domain. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return ownerDomainRoute(request, params, "dns_token_create_failed", schema, addDnsToken);
}
