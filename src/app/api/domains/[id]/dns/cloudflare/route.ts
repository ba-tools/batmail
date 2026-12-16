import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { internalErrorResponse } from "@/platform/http/api-errors";
import {
  configureCloudflareDnsControl,
  DomainControlError,
  previewCloudflareDnsControl,
} from "@/modules/domains/infrastructure/domain-control";

const confirmationSchema = z.object({ confirmed: z.literal(true) });

function domainErrorResponse(error: DomainControlError, correlationId: string) {
  return withCorrelationId(
    NextResponse.json(
      { error: "Cloudflare DNS operation failed", code: error.code },
      { status: error.status },
    ),
    correlationId,
  );
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const correlationId = requestCorrelationId(request);
  const { id } = await params;
  try {
    const data = await previewCloudflareDnsControl(
      ctx,
      id,
    );
    return withCorrelationId(NextResponse.json({ data }), correlationId);
  } catch (error) {
    if (error instanceof DomainControlError) {
      return domainErrorResponse(error, correlationId);
    }
    return internalErrorResponse(
      "domain_dns_cloudflare_preview_failed",
      error,
      {
        domainId: id,
        correlationId,
      },
    );
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const body = await request.json().catch(() => null);
  if (!confirmationSchema.safeParse(body).success) {
    return NextResponse.json(
      { error: "Explicit DNS change confirmation required" },
      { status: 400 },
    );
  }
  const correlationId = requestCorrelationId(request);
  const { id } = await params;
  try {
    const data = await configureCloudflareDnsControl(
      ctx,
      id,
    );
    return withCorrelationId(NextResponse.json({ data }), correlationId);
  } catch (error) {
    if (error instanceof DomainControlError) {
      return domainErrorResponse(error, correlationId);
    }
    return internalErrorResponse(
      "domain_dns_cloudflare_configure_failed",
      error,
      {
        domainId: id,
        correlationId,
      },
    );
  }
}
