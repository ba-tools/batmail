import { NextRequest } from "next/server";
import { z } from "zod";
import { optionIds, ownerDomainRoute, planHashSchema } from "@/app/api/_lib/domain-owner-route";
import { archiveDomain } from "@/modules/domains/infrastructure/domain-lifecycle";

type Params = { params: Promise<{ id: string }> };

const archiveSchema = z
  .object({
    // What the owner ticked to clean up outside; nothing by default.
    cleanup: optionIds.optional(),
    // The plan the owner saw: a changed one is refused.
    planHash: planHashSchema,
  })
  .strict();

// POST /api/domains/[id]/archive — archive a domain. Owner only.
export async function POST(request: NextRequest, { params }: Params) {
  return ownerDomainRoute(request, params, "domain_archive_failed", archiveSchema, (ctx, id, body) =>
    archiveDomain(ctx, id, body),
  );
}
