import { NextRequest } from "next/server";
import { ownerRoutingRoute } from "@/app/api/_lib/routing-route";
import { readRouting } from "@/modules/routing/infrastructure/routing-admin";

export const dynamic = "force-dynamic";

// GET /api/routing — each active domain's catch-all, aliases and rules.
export async function GET(request: NextRequest) {
  const response = await ownerRoutingRoute(request, "routing_read_failed", null, (ctx) =>
    readRouting(ctx),
  );
  response.headers.set("Cache-Control", "no-store");
  return response;
}
