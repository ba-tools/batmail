import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import {
  MailboxError,
  requestEmptyTrash,
  requestPermanentPurge,
} from "@/modules/mailbox/infrastructure/mailbox-service";

const purgeItemSchema = z
  .object({
    messageId: z.string().uuid(),
    accountId: z.string().uuid(),
    confirmation: z.literal("PERMANENTLY PURGE"),
  })
  .strict();

const emptyTrashSchema = z
  .object({
    scope: z.literal("all"),
    confirmation: z.literal("EMPTY TRASH"),
  })
  .strict();

const purgeSchema = z.union([purgeItemSchema, emptyTrashSchema]);

export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const parsed = purgeSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Explicit permanent-purge confirmation is required" },
      { status: 400 },
    );
  }
  const correlationId = requestCorrelationId(request);
  try {
    const affected =
      "scope" in parsed.data
        ? await requestEmptyTrash(ctx)
        : await requestPermanentPurge(ctx, {
            messageId: parsed.data.messageId,
            accountId: parsed.data.accountId,
          }).then(() => 1);
    return withCorrelationId(
      NextResponse.json({ queued: true, affected }, { status: 202 }),
      correlationId,
    );
  } catch (error) {
    if (error instanceof MailboxError) {
      return NextResponse.json(
        { error: error.code },
        { status: error.code === "MAILBOX_READ_ONLY" ? 409 : 404 },
      );
    }
    throw error;
  }
}
