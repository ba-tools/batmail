import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { createDraft, DraftError, listActiveDrafts } from "@/modules/drafts/infrastructure/draft-service";
import { listDraftAttachments } from "@/modules/drafts/infrastructure/draft-attachments";

const createSchema = z
  .object({
    accountId: z.string().uuid(),
    mode: z.enum(["new", "reply", "replyAll", "forward"]).default("new"),
    parentMessageId: z.string().uuid().nullable().optional(),
    clientIdempotencyKey: z.string().min(8).max(128).optional(),
    subject: z.string().max(998).optional(),
    text: z.string().max(10_000_000).optional(),
    html: z.string().max(10_000_000).optional(),
    recipients: z
      .array(
        z.object({
          type: z.enum(["TO", "CC", "BCC", "REPLY_TO"]),
          address: z.string().email(),
        }),
      )
      .max(300)
      .optional(),
    /** The reader's time zone, for the date a reply or forward quotes. */
    timeZone: z.string().max(64).optional(),
  })
  .strict();

export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const drafts = await listActiveDrafts(auth.ctx);
  return NextResponse.json({ data: drafts });
}

export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const parsed = createSchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation error", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  try {
    const correlationId = requestCorrelationId(request);
    const draft = await createDraft(ctx, {
      ...parsed.data,
    });
    // A forward starts with the original's files.
    const attachments = await listDraftAttachments(ctx, draft.id);
    return withCorrelationId(
      NextResponse.json({ data: { ...draft, attachments } }, { status: 201 }),
      correlationId,
    );
  } catch (error) {
    if (error instanceof DraftError) {
      return NextResponse.json(
        { error: error.code },
        { status: 404 },
      );
    }
    throw error;
  }
}
