import { NextRequest } from "next/server";
import { z } from "zod";
import { ownerRoutingRoute } from "@/app/api/_lib/routing-route";
import { tryRoute } from "@/modules/routing/infrastructure/routing-admin";

const schema = z
  .object({
    domainId: z.string().uuid(),
    recipient: z.string().trim().min(1).max(320),
    from: z.string().trim().max(320).nullable().optional(),
    subject: z.string().max(200).nullable().optional(),
  })
  .strict();

// POST /api/routing/try — where mail like this would go now. Nothing is sent
// or received; POST keeps the address out of the URL.
export async function POST(request: NextRequest) {
  return ownerRoutingRoute(request, "routing_try_failed", schema, (ctx, body) =>
    tryRoute(ctx, body.domainId, {
      recipient: body.recipient,
      from: body.from || null,
      subject: body.subject || null,
    }),
  );
}
