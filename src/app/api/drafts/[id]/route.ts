import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import {
  discardDraft,
  DraftError,
  getDraftForComposer,
  saveDraft,
} from "@/modules/drafts/infrastructure/draft-service";

const recipientSchema = z.object({
  type: z.enum(["TO", "CC", "BCC", "REPLY_TO"]),
  address: z.string().email(),
});

const saveSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    accountId: z.string().uuid(),
    subject: z.string().max(998),
    // The server derives the plain text from the HTML; text alone
    // keeps a plain-text draft.
    text: z.string().max(10_000_000).optional(),
    html: z.string().max(2_000_000).optional(),
    includeSignature: z.boolean().optional(),
    recipients: z.array(recipientSchema).max(300),
  })
  .strict();

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(_request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  try {
    return NextResponse.json({
      data: await getDraftForComposer(
        ctx,
        (await params).id,
      ),
    });
  } catch (error) {
    if (error instanceof DraftError) {
      return NextResponse.json({ error: error.code }, { status: 404 });
    }
    throw error;
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const parsed = saveSchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation error", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  try {
    return NextResponse.json({
      data: await saveDraft(ctx, {
        draftId: (await params).id,
        ...parsed.data,
      }),
    });
  } catch (error) {
    if (error instanceof DraftError) {
      return NextResponse.json(
        { error: error.code },
        {
          status:
            error.code === "DRAFT_REVISION_CONFLICT" ? 409 : 404,
        },
      );
    }
    throw error;
  }
}

// DELETE /api/drafts/:id — discard a draft and its attached files.
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const correlationId = requestCorrelationId(request);
  try {
    await discardDraft(ctx, {
      draftId: (await params).id,
    });
    return withCorrelationId(NextResponse.json({ success: true }), correlationId);
  } catch (error) {
    if (error instanceof DraftError) {
      return NextResponse.json({ error: error.code }, { status: 404 });
    }
    throw error;
  }
}
