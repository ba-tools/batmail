import { systemContext } from "@/platform/context";
import { requestCorrelationId } from "@/platform/correlation/correlation";
import type { NextRequest } from "next/server";
import { handleProviderWebhook } from "@/modules/inbound/infrastructure/provider-webhook";

export const runtime = "nodejs";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ domainId: string }> },
) {
  const { domainId } = await params;
  const ctx = systemContext("webhook", requestCorrelationId(request));
  return handleProviderWebhook(ctx, request, "resend", domainId);
}
