import { NextRequest } from "next/server";
import { ownerDeliverabilityRoute } from "@/app/api/_lib/deliverability-route";
import { checkDomainAuthentication } from "@/modules/domains/infrastructure/domain-authentication";

// POST /api/deliverability/domains/<id>/check: look the domain's SPF, DKIM
// and DMARC up now (bounded DNS lookups) and keep the result.
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return ownerDeliverabilityRoute(request, "domain_auth_check_failed", (await params).id, (ctx, id) =>
    checkDomainAuthentication(ctx, id),
  );
}
