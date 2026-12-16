import { systemContext } from "@/platform/context";
import { requestCorrelationId } from "@/platform/correlation/correlation";
import type { NextRequest } from "next/server";
import { handleProviderWebhook } from "@/modules/inbound/infrastructure/provider-webhook";

export const runtime = "nodejs";

/** The Cloudflare relay's signed notice of an email waiting in the drop box. */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ domainId: string }> },
) {
  const { domainId } = await params;
  const ctx = systemContext("webhook", requestCorrelationId(request));
  return handleProviderWebhook(ctx, request, "cloudflare", domainId);
}
