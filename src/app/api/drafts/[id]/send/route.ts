import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { DraftError, queueDraft } from "@/modules/drafts/infrastructure/draft-service";
import { OutboundCommandError } from "@/modules/outbound/infrastructure/queue-outbound";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const correlationId = requestCorrelationId(request);
  // The revision the composer last saw; a draft changed since is a conflict.
  const body = (await request.json().catch(() => null)) as { expectedRevision?: unknown } | null;
  const expectedRevision =
    typeof body?.expectedRevision === "number" && Number.isInteger(body.expectedRevision)
      ? body.expectedRevision
      : undefined;
  try {
    const queued = await queueDraft(ctx, {
      expectedRevision,
      draftId: (await params).id,
    });
    return withCorrelationId(
      NextResponse.json(
        { data: queued },
        { status: queued.idempotentReplay ? 200 : 202 },
      ),
      correlationId,
    );
  } catch (error) {
    if (error instanceof DraftError) {
      return NextResponse.json(
        { error: error.code },
        {
          status:
            error.code === "DRAFT_REVISION_CONFLICT" ||
            error.code === "ATTACHMENTS_NOT_READY"
              ? 409
              : 404,
        },
      );
    }
    if (error instanceof OutboundCommandError) {
      return NextResponse.json(
        // A refusal for suppressed recipients names them: the writer typed them.
        { error: error.code, ...(error.suppressed.length ? { suppressed: error.suppressed } : {}) },
        { status: error.code === "SENDING_ACCOUNT_NOT_FOUND" ? 404 : 409 },
      );
    }
    throw error;
  }
}
