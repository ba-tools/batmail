import { NextRequest } from "next/server";
import { z } from "zod";
import { ownerRoutingRoute } from "@/app/api/_lib/routing-route";
import { addAlias } from "@/modules/routing/infrastructure/routing-admin";
import { aliasNameSchema } from "@/modules/routing/domain/routing-schemas";

const schema = z.object({ accountId: z.string().uuid(), name: aliasNameSchema }).strict();

// POST /api/routing/aliases — another name for an address, on its domain.
export async function POST(request: NextRequest) {
  return ownerRoutingRoute(
    request,
    "routing_alias_create_failed",
    schema,
    (ctx, body) => addAlias(ctx, body.accountId, body.name),
    201,
  );
}
