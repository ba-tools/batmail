import { NextRequest } from "next/server";
import { z } from "zod";
import { ownerDomainRoute } from "@/app/api/_lib/domain-owner-route";
import { finishDomainCleanup } from "@/modules/domains/infrastructure/domain-lifecycle";

type Params = { params: Promise<{ id: string }> };

const cleanupSchema = z
  .object({
    // Setups whose cleanup the owner gives up on: left at the provider.
    keep: z.array(z.string().uuid()).max(20).optional(),
  })
  .strict();

// POST /api/domains/[id]/cleanup — finish the cleanup outside batmail the
// owner ticked when archiving or deleting. Owner only.
export async function POST(request: NextRequest, { params }: Params) {
  return ownerDomainRoute(request, params, "domain_cleanup_failed", cleanupSchema, (ctx, id, body) =>
    finishDomainCleanup(ctx, id, body),
  );
}
