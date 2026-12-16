import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { bulkMailboxAction, MailboxError } from "@/modules/mailbox/infrastructure/mailbox-service";

const bulkSchema = z
  .object({
    targets: z
      .array(
        z.object({
          messageId: z.string().uuid(),
          accountId: z.string().uuid(),
        }),
      )
      .min(1)
      .max(100),
    action: z.enum([
      "delete",
      "restore",
      "markRead",
      "markUnread",
      "addLabel",
      "removeLabel",
      "archive",
      "moveToInbox",
      "star",
      "unstar",
      "spam",
      "notSpam",
      "undoSpam",
    ]),
    label: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^[^<>{}\u0000-\u001f]+$/)
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.action === "addLabel" || value.action === "removeLabel") &&
      !value.label
    ) {
      context.addIssue({
        code: "custom",
        path: ["label"],
        message: "A label is required for label actions",
      });
    }
  });

export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const parsed = bulkSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation error", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const correlationId = requestCorrelationId(request);
  let affected: number;
  try {
    affected = await bulkMailboxAction(ctx, {
      targets: parsed.data.targets,
      action: parsed.data.action === "delete" ? "trash" : parsed.data.action,
      label: parsed.data.label,
    });
  } catch (error) {
    // Nothing in an archived mailbox changes.
    if (error instanceof MailboxError && error.code === "MAILBOX_READ_ONLY") {
      return NextResponse.json({ error: error.code }, { status: 409 });
    }
    throw error;
  }
  return withCorrelationId(
    NextResponse.json({ success: true, affected }),
    correlationId,
  );
}
