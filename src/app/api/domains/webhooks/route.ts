import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { DomainControlError } from "@/modules/domains/infrastructure/domain-control";
import {
  describeWebhookAddress,
  reregisterWebhooks,
} from "@/modules/domains/infrastructure/webhook-address";

/** Whether every domain's provider webhooks point at the current webhook address. */
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  try {
    return NextResponse.json({ data: await describeWebhookAddress(auth.ctx) });
  } catch (error) {
    return internalErrorResponse("domain_webhook_address_failed", error, {});
  }
}

/** Points every domain's provider webhooks at the current webhook address. */
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const correlationId = requestCorrelationId(request);
  try {
    const data = await reregisterWebhooks(auth.ctx);
    return withCorrelationId(NextResponse.json({ data }), correlationId);
  } catch (error) {
    if (error instanceof DomainControlError) {
      return withCorrelationId(
        NextResponse.json({ error: "Webhook update failed", code: error.code }, { status: error.status }),
        correlationId,
      );
    }
    return internalErrorResponse("domain_webhook_reregister_failed", error, { correlationId });
  }
}
