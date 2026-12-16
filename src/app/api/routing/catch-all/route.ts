import { NextRequest } from "next/server";
import { z } from "zod";
import { ownerRoutingRoute } from "@/app/api/_lib/routing-route";
import { setCatchAll } from "@/modules/routing/infrastructure/routing-admin";

const schema = z
  .object({ domainId: z.string().uuid(), accountId: z.string().uuid().nullable() })
  .strict();

// PUT /api/routing/catch-all — where mail to an unknown name goes; null: refused.
export async function PUT(request: NextRequest) {
  return ownerRoutingRoute(request, "routing_catch_all_failed", schema, (ctx, body) =>
    setCatchAll(ctx, body.domainId, body.accountId),
  );
}
