import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { internalErrorResponse } from "@/platform/http/api-errors";
import {
  configureDomainWebhookControl,
  DomainControlError,
} from "@/modules/domains/infrastructure/domain-control";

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
    const data = await configureDomainWebhookControl(
      ctx,
      id,
    );
    return withCorrelationId(NextResponse.json({ data }), correlationId);
  } catch (error) {
    if (error instanceof DomainControlError) {
      return withCorrelationId(
        NextResponse.json(
          { error: "Webhook configuration failed", code: error.code },
          { status: error.status },
        ),
        correlationId,
      );
    }
    return internalErrorResponse("domain_webhook_configure_failed", error, {
      domainId: id,
      correlationId,
    });
  }
}
