import { NextRequest } from "next/server";
import { z } from "zod";
import { optionIds, ownerDomainRoute, planHashSchema } from "@/app/api/_lib/domain-owner-route";
import { deleteDomain } from "@/modules/domains/infrastructure/domain-lifecycle";

type Params = { params: Promise<{ id: string }> };

const deleteSchema = z
  .object({
    // The domain's name, typed by the owner.
    confirmName: z.string().min(1).max(253),
    cleanup: optionIds.optional(),
    planHash: planHashSchema,
  })
  .strict();

// POST /api/domains/[id]/delete — delete a domain or an archive for good.
export async function POST(request: NextRequest, { params }: Params) {
  return ownerDomainRoute(request, params, "domain_delete_failed", deleteSchema, (ctx, id, body) =>
    deleteDomain(ctx, id, body),
  );
}
