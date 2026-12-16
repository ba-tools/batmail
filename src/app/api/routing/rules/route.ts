import { NextRequest } from "next/server";
import { z } from "zod";
import { ownerRoutingRoute } from "@/app/api/_lib/routing-route";
import { createRule } from "@/modules/routing/infrastructure/routing-admin";
import { ruleSchema } from "@/modules/routing/domain/routing-schemas";

const schema = z.object({ domainId: z.string().uuid(), rule: ruleSchema }).strict();

// POST /api/routing/rules — a new rule, last in the domain's order.
export async function POST(request: NextRequest) {
  return ownerRoutingRoute(
    request,
    "routing_rule_create_failed",
    schema,
    (ctx, body) => createRule(ctx, body.domainId, body.rule),
    201,
  );
}
