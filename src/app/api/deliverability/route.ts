import { NextRequest } from "next/server";
import { ownerDeliverabilityRoute } from "@/app/api/_lib/deliverability-route";
import { readDeliverability } from "@/modules/domains/infrastructure/domain-authentication";

export const dynamic = "force-dynamic";

// GET /api/deliverability: each active domain's last SPF/DKIM/DMARC check,
// and the suppression list. Owner only.
export async function GET(request: NextRequest) {
  return ownerDeliverabilityRoute(request, "deliverability_read_failed", null, (ctx) =>
    readDeliverability(ctx),
  );
}
