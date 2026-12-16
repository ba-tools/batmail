import { NextRequest, NextResponse } from "next/server";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import { requireSession } from "@/platform/session";
import type { RequestContext } from "@/platform/context";
import { DomainControlError } from "@/modules/domains/infrastructure/domain-control";

/** One owner-only domain change, with errors named by category only. */
export async function ownerDomainMutation(
  request: NextRequest,
  event: string,
  run: (ctx: RequestContext) => Promise<unknown>,
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const correlationId = requestCorrelationId(request);
  try {
    const data = await run(ctx);
    return withCorrelationId(NextResponse.json({ data }), correlationId);
  } catch (error) {
    if (error instanceof DomainControlError) {
      logPrivateError(`${event}_rejected`, {
        correlationId,
        errorCode: error.code,
        httpStatus: error.status,
      });
      return withCorrelationId(
        NextResponse.json({ error: "Domain operation failed", code: error.code }, { status: error.status }),
        correlationId,
      );
    }
    return internalErrorResponse(`${event}_failed`, error, {
      correlationId,
    });
  }
}
