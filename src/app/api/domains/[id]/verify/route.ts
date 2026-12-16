import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { DomainControlError } from "@/modules/domains/infrastructure/domain-control";
import { verifyDomainOrRestore } from "@/modules/domains/infrastructure/domain-lifecycle";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const correlationId = requestCorrelationId(request);
  const { id } = await params;
  try {
    // A domain being restored becomes active once verified.
    const { view: data, restore } = await verifyDomainOrRestore(
      ctx,
      id,
    );
    return withCorrelationId(NextResponse.json({ data, restore }), correlationId);
  } catch (error) {
    if (error instanceof DomainControlError) {
      return withCorrelationId(
        NextResponse.json(
          { error: "Domain verification failed", code: error.code },
          { status: error.status },
        ),
        correlationId,
      );
    }
    return internalErrorResponse("domain_control_verify_failed", error, {
      domainId: id,
      correlationId,
    });
  }
}
