import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import {
  bulkMailboxActionForList,
  MailboxError,
  type MailboxListFolder,
} from "@/modules/mailbox/infrastructure/mailbox-service";

const FOLDERS = ["INBOX", "SENT", "ARCHIVE", "TRASH", "SPAM", "STARRED"] as const satisfies readonly MailboxListFolder[];
const labelSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[^<>{}\u0000-\u001f]+$/);

const schema = z
  .object({
    // The list as the reader sees it: the same scope, folder and search.
    list: z
      .object({
        accountId: z.string().uuid().nullable().optional(),
        domainId: z.string().uuid().nullable().optional(),
        folder: z.enum(FOLDERS).nullable().optional(),
        label: labelSchema.nullable().optional(),
        search: z.string().max(512).nullable().optional(),
        timeZone: z.string().max(64).nullable().optional(),
        conversations: z.boolean().optional(),
      })
      .strict(),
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
    ]),
    label: labelSchema.optional(),
    // The second confirmation, typed out like the other wide changes.
    confirmation: z.literal("ALL RESULTS"),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.action === "addLabel" || value.action === "removeLabel") && !value.label) {
      context.addIssue({ code: "custom", path: ["label"], message: "A label is required for label actions" });
    }
  });

// POST /api/emails/bulk/all — one change to every message a list shows,
// loaded or not, after a second confirmation.
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Validation error", details: parsed.error.flatten() }, { status: 400 });
  }
  const { list, action, label } = parsed.data;
  try {
    const result = await bulkMailboxActionForList(auth.ctx, {
      list: { ...list, scope: "active" },
      action: action === "delete" ? "trash" : action,
      label,
    });
    return withCorrelationId(NextResponse.json({ success: true, ...result }), requestCorrelationId(request));
  } catch (error) {
    // Nothing in an archived mailbox changes.
    if (error instanceof MailboxError && error.code === "MAILBOX_READ_ONLY") {
      return NextResponse.json({ error: error.code }, { status: 409 });
    }
    throw error;
  }
}
