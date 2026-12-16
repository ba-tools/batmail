import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { internalErrorResponse } from "@/platform/http/api-errors";
import {
  listTrustedSenders,
  TrustedSenderError,
  trustSenderOfMessage,
} from "@/modules/privacy/infrastructure/trusted-senders";

// GET /api/trusted-senders — the senders whose remote content loads.
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  return NextResponse.json({ data: await listTrustedSenders(ctx) });
}

const trustSchema = z
  .object({
    messageId: z.string().uuid(),
    accountId: z.string().uuid(),
  })
  .strict();

// POST /api/trusted-senders — always load remote content from the sender of
// one message the caller can see.
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const parsed = trustSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Validation error" }, { status: 400 });
  }
  const correlationId = requestCorrelationId(request);
  try {
    const result = await trustSenderOfMessage(ctx, {
      messageId: parsed.data.messageId,
      accountId: parsed.data.accountId,
    });
    return withCorrelationId(
      NextResponse.json(
        { success: true, created: result.created },
        { status: result.created ? 201 : 200 },
      ),
      correlationId,
    );
  } catch (error) {
    if (error instanceof TrustedSenderError) {
      return NextResponse.json(
        { error: error.code },
        { status: error.code === "MAILBOX_ITEM_NOT_FOUND" ? 404 : 409 },
      );
    }
    return internalErrorResponse("trusted_sender_failed", error, {
    });
  }
}
