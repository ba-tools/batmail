import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import {
  DraftAttachmentError,
  detachDraftAttachment,
} from "@/modules/drafts/infrastructure/draft-attachments";

// DELETE /api/drafts/:id/attachments/:attachmentId — remove a file from a draft.
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; attachmentId: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const { id, attachmentId } = await params;
  const expectedRevision = Number(request.nextUrl.searchParams.get("expectedRevision"));
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
    return NextResponse.json({ error: "expectedRevision is required" }, { status: 400 });
  }
  const correlationId = requestCorrelationId(request);
  try {
    const result = await detachDraftAttachment(ctx, {
      draftId: id,
      attachmentId,
      expectedRevision,
    });
    return withCorrelationId(NextResponse.json({ data: result }), correlationId);
  } catch (error) {
    if (error instanceof DraftAttachmentError) {
      return NextResponse.json(
        { error: error.code },
        { status: error.code === "DRAFT_REVISION_CONFLICT" ? 409 : 404 },
      );
    }
    throw error;
  }
}
