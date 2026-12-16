import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/platform/session";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { readLimitedFormData, RequestBodyTooLargeError } from "@/platform/http/limited-body";
import {
  DraftAttachmentError,
  MAX_UPLOAD_REQUEST_BYTES,
  storeDraftAttachments,
} from "@/modules/drafts/infrastructure/draft-attachments";

const STATUS: Record<DraftAttachmentError["code"], number> = {
  DRAFT_NOT_FOUND: 404,
  ATTACHMENT_NOT_FOUND: 404,
  TOO_MANY_ATTACHMENTS: 400,
  ATTACHMENT_TOO_LARGE: 413,
  ATTACHMENTS_TOO_LARGE: 413,
  EMPTY_ATTACHMENT: 400,
  DRAFT_REVISION_CONFLICT: 409,
  INVALID_UPLOAD_KEY: 400,
  // The commit's answer was lost; retrying with the same key is safe.
  UPLOAD_UNCONFIRMED: 503,
};

// POST /api/drafts/:id/attachments — multipart: one file in "attachment",
// "expectedRevision" (the draft revision the composer last saw) and
// "uploadKey" (the same on every retry of this upload). Stored in quarantine
// and checked by the worker.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  let form: FormData;
  try {
    form = await readLimitedFormData(request, MAX_UPLOAD_REQUEST_BYTES);
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof RequestBodyTooLargeError
            ? "ATTACHMENTS_TOO_LARGE"
            : "Invalid attachment request",
      },
      { status: error instanceof RequestBodyTooLargeError ? 413 : 400 },
    );
  }
  const files = form
    .getAll("attachment")
    .filter((value): value is File => value instanceof File);
  const expectedRevision = Number(form.get("expectedRevision"));
  const uploadKey = form.get("uploadKey");
  if (
    files.length !== 1 ||
    !Number.isInteger(expectedRevision) ||
    expectedRevision < 1 ||
    typeof uploadKey !== "string"
  ) {
    return NextResponse.json({ error: "Invalid attachment request" }, { status: 400 });
  }
  const correlationId = requestCorrelationId(request);
  try {
    const stored = await storeDraftAttachments(ctx, {
      draftId: (await params).id,
      expectedRevision,
      clientUploadKey: uploadKey,
      file: {
        filename: files[0].name,
        contentType: files[0].type,
        bytes: new Uint8Array(await files[0].arrayBuffer()),
      },
    });
    return withCorrelationId(
      NextResponse.json({ data: stored }, { status: stored.replayed ? 200 : 201 }),
      correlationId,
    );
  } catch (error) {
    if (error instanceof DraftAttachmentError) {
      return NextResponse.json({ error: error.code }, { status: STATUS[error.code] });
    }
    return internalErrorResponse("draft_attachment_upload_failed", error, {
    });
  }
}
