import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import {
  getMailboxMessage,
  MailboxError,
  restoreMailboxItem,
  trashMailboxItem,
} from "@/modules/mailbox/infrastructure/mailbox-service";
import { getPrivacySettings } from "@/modules/privacy/infrastructure/privacy-settings";

const actionSchema = z
  .object({
    action: z.enum(["trash", "restore"]),
    accountId: z.string().uuid(),
  })
  .strict();

function errorResponse(error: MailboxError) {
  // An archived mailbox exists but changes for nothing.
  return NextResponse.json(
    { error: error.code },
    { status: error.code === "MAILBOX_READ_ONLY" ? 409 : 404 },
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
  try {
    const privacy = await getPrivacySettings(ctx);
    const data = await getMailboxMessage(ctx, {
      messageId: (await params).id,
      accountId: request.nextUrl.searchParams.get("accountId"),
      // Opening a message reads it; a background refresh (`passive=1`) must
      // not undo a deliberate "mark as unread".
      markRead: request.nextUrl.searchParams.get("passive") !== "1",
      wholeConversation: request.nextUrl.searchParams.get("conversation") === "1",
      allowRemoteContent:
        request.nextUrl.searchParams.get("remoteContent") === "allow",
      remoteContentDefault: privacy.remoteContent,
    });
    return withCorrelationId(NextResponse.json({ data }), correlationId);
  } catch (error) {
    if (error instanceof MailboxError) return errorResponse(error);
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
  const parsed = actionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  }
  const correlationId = requestCorrelationId(request);
  const messageId = (await params).id;
  const common = {
    messageId,
    accountId: parsed.data.accountId,
    correlationId,
  };
  try {
    if (parsed.data.action === "restore") {
      await restoreMailboxItem(ctx, common);
    } else {
      await trashMailboxItem(ctx, common);
    }
    return withCorrelationId(
      NextResponse.json({ success: true }),
      correlationId,
    );
  } catch (error) {
    if (error instanceof MailboxError) return errorResponse(error);
    throw error;
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const accountId = request.nextUrl.searchParams.get("accountId");
  if (!accountId) {
    return NextResponse.json(
      { error: "accountId is required" },
      { status: 400 },
    );
  }
  const correlationId = requestCorrelationId(request);
  try {
    await trashMailboxItem(ctx, {
      messageId: (await params).id,
      accountId,
    });
    return withCorrelationId(
      NextResponse.json({ success: true }),
      correlationId,
    );
  } catch (error) {
    if (error instanceof MailboxError) return errorResponse(error);
    throw error;
  }
}
