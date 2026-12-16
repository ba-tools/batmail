import { NextRequest } from "next/server";
import { z } from "zod";
import { ownerRoutingRoute } from "@/app/api/_lib/routing-route";
import { reorderRules } from "@/modules/routing/infrastructure/routing-admin";

const schema = z
  .object({ domainId: z.string().uuid(), ruleIds: z.array(z.string().uuid()).max(500) })
  .strict();

// PUT /api/routing/rules/order — every rule of the domain, in its new order.
export async function PUT(request: NextRequest) {
  return ownerRoutingRoute(request, "routing_rule_order_failed", schema, (ctx, body) =>
    reorderRules(ctx, body.domainId, body.ruleIds),
  );
}
