import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { internalErrorResponse } from "@/platform/http/api-errors";
import type { RequestContext } from "@/platform/context";
import { RoutingError } from "@/modules/routing/infrastructure/routing-admin";

/**
 * Runs an owner-only routing request: the owner's context, a JSON body
 * parsed with `schema` (none: no body), and RoutingError codes answered with
 * their status. Routing decides where mail goes, so members can't change it.
 */
export async function ownerRoutingRoute<T extends z.ZodTypeAny, R>(
  request: NextRequest,
  label: string,
  schema: T | null,
  run: (ctx: RequestContext, body: z.infer<T>) => Promise<R>,
  status = 200,
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  let body: unknown = {};
  if (schema) {
    body = await request.json().catch(() => null);
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request", code: "VALIDATION_ERROR" }, { status: 422 });
    }
    body = parsed.data;
  }
  const correlationId = requestCorrelationId(request);
  try {
    const data = await run(ctx, body as z.infer<T>);
    return withCorrelationId(NextResponse.json({ data }, { status }), correlationId);
  } catch (error) {
    if (error instanceof RoutingError) {
      return withCorrelationId(
        NextResponse.json({ error: "Routing change refused", code: error.code }, { status: error.status }),
        correlationId,
      );
    }
    return internalErrorResponse(label, error, { correlationId });
  }
}
