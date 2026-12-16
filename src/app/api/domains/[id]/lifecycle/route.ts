import { NextRequest } from "next/server";
import { ownerDomainRoute } from "@/app/api/_lib/domain-owner-route";
import { describeDomainLifecycle } from "@/modules/domains/infrastructure/domain-lifecycle";

type Params = { params: Promise<{ id: string }> };

// GET /api/domains/[id]/lifecycle — what archiving or deleting the domain
// does inside batmail and outside, with what the owner may tick.
export async function GET(request: NextRequest, { params }: Params) {
  return ownerDomainRoute(request, params, "domain_lifecycle_plan_failed", null, (ctx, id) =>
    describeDomainLifecycle(ctx, id),
  );
}
