import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { internalErrorResponse } from "@/platform/http/api-errors";
import type { RequestContext } from "@/platform/context";
import { DomainAuthenticationError } from "@/modules/domains/infrastructure/domain-authentication";
import { SuppressionError } from "@/modules/deliverability/infrastructure/suppression";

const idSchema = z.string().uuid();

/**
 * Runs an owner-only Deliverability request: the owner's context, an
 * optional record id from the path (a malformed one is not found), and the
 * module's errors answered with their status. Never cached.
 */
export async function ownerDeliverabilityRoute<R>(
  request: NextRequest,
  label: string,
  id: string | null,
  run: (ctx: RequestContext, id: string) => Promise<R>,
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const correlationId = requestCorrelationId(request);
  const respond = (body: unknown, status = 200) => {
    const response = withCorrelationId(NextResponse.json(body, { status }), correlationId);
    response.headers.set("Cache-Control", "no-store");
    return response;
  };
  if (id !== null && !idSchema.safeParse(id).success) {
    return respond({ error: "Not found", code: "NOT_FOUND" }, 404);
  }
  try {
    return respond({ data: await run(ctx, id ?? "") });
  } catch (error) {
    if (error instanceof DomainAuthenticationError || error instanceof SuppressionError) {
      return respond({ error: "Not found", code: error.code }, 404);
    }
    return internalErrorResponse(label, error, { correlationId });
  }
}
