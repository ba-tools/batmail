import { NextRequest, NextResponse } from "next/server";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { requireSession } from "@/platform/session";
import { enqueueCatchUpJobs } from "@/modules/maintenance/infrastructure/reconciliation-scheduler";

export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;

  const correlationId = requestCorrelationId(request);
  try {
    const queued = await enqueueCatchUpJobs(ctx, {
      idempotencyScope: `manual:${correlationId}`,
    });
    return withCorrelationId(
      NextResponse.json({ queued }, { status: 202 }),
      correlationId,
    );
  } catch (error) {
    return internalErrorResponse("mail_reconciliation_queue_failed", error, {
      correlationId,
    });
  }
}
