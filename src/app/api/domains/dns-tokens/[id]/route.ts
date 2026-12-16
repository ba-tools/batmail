import type { NextRequest } from "next/server";
import { z } from "zod";
import { ownerDomainRoute } from "@/app/api/_lib/domain-owner-route";
import { removeDnsToken, updateDnsToken } from "@/modules/domains/infrastructure/dns-tokens";

const updateSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    token: z.string().trim().min(8).max(512).optional(),
  })
  .strict()
  .refine((value) => value.name !== undefined || value.token !== undefined, { message: "Nothing to change" });

type Params = { params: Promise<{ id: string }> };

export async function PATCH(request: NextRequest, { params }: Params) {
  return ownerDomainRoute(request, params, "dns_token_update_failed", updateSchema, updateDnsToken);
}

export async function DELETE(request: NextRequest, { params }: Params) {
  return ownerDomainRoute(request, params, "dns_token_remove_failed", null, async (ctx, id) => {
    await removeDnsToken(ctx, id);
    return { removed: true };
  });
}
