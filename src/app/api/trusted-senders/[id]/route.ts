import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import {
  removeTrustedSender,
  TrustedSenderError,
} from "@/modules/privacy/infrastructure/trusted-senders";

// DELETE /api/trusted-senders/:id — stop trusting a sender.
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const correlationId = requestCorrelationId(request);
  try {
    await removeTrustedSender(ctx, {
      id,
    });
    return withCorrelationId(NextResponse.json({ success: true }), correlationId);
  } catch (error) {
    if (error instanceof TrustedSenderError) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    throw error;
  }
}
