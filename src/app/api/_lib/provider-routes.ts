import { NextRequest, NextResponse } from "next/server";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import { requireSession } from "@/platform/session";
import type { RequestContext } from "@/platform/context";
import { ProviderConnectionError } from "@/modules/providers/infrastructure/provider-connections";

/**
 * Runs one owner-only provider connection change: signed in, owner, an
 * audit context, and errors named by category, never provider text.
 */
export async function ownerProviderMutation(
  request: NextRequest,
  event: string,
  run: (ctx: RequestContext) => Promise<unknown>,
  successStatus = 200,
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const correlationId = requestCorrelationId(request);
  try {
    const data = await run(ctx);
    return withCorrelationId(
      successStatus === 204
        ? new NextResponse(null, { status: 204 })
        : NextResponse.json({ data }, { status: successStatus }),
      correlationId,
    );
  } catch (error) {
    if (error instanceof ProviderConnectionError) {
      logPrivateError(`${event}_rejected`, {
        correlationId,
        errorCode: error.code,
        httpStatus: error.status,
      });
      return withCorrelationId(
        NextResponse.json(
          { error: "Provider connection change failed", code: error.code },
          { status: error.status },
        ),
        correlationId,
      );
    }
    return internalErrorResponse(`${event}_failed`, error, {
      correlationId,
    });
  }
}

export async function readJson(request: NextRequest) {
  return request.json().catch(() => null);
}

export function invalidBody(message = "Invalid request body") {
  return NextResponse.json({ error: message }, { status: 400 });
}
