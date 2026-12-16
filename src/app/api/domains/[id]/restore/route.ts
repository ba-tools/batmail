import { NextRequest } from "next/server";
import { z } from "zod";
import { directionSchema, ownerDomainRoute } from "@/app/api/_lib/domain-owner-route";
import { restoreDomain } from "@/modules/domains/infrastructure/domain-lifecycle";

type Params = { params: Promise<{ id: string }> };

const restoreSchema = z
  .object({ receiving: directionSchema, sending: directionSchema })
  .strict()
  .refine((value) => value.receiving || value.sending);

// POST /api/domains/[id]/restore — restore an archive, or carry on with a
// restore that stopped. Owner only.
export async function POST(request: NextRequest, { params }: Params) {
  return ownerDomainRoute(request, params, "domain_restore_failed", restoreSchema, (ctx, id, body) =>
    restoreDomain(ctx, id, body),
  );
}
