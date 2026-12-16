import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import crypto from "node:crypto";
import { requireSession } from "@/platform/session";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import {
  OutboundCommandError,
  queueOutboundMessage,
} from "@/modules/outbound/infrastructure/queue-outbound";
import { listMailbox, type MailboxListFolder } from "@/modules/mailbox/infrastructure/mailbox-service";

const scopeIdSchema = z.string().uuid().nullable();
const LIST_FOLDERS = new Set<MailboxListFolder>(["INBOX", "SENT", "ARCHIVE", "TRASH", "SPAM", "STARRED"]);

// GET /api/emails — list emails with filters
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;

  const { searchParams } = request.nextUrl;
  const accountId = searchParams.get("accountId");
  const domainId = searchParams.get("domainId");
  const direction = searchParams.get("direction");
  const folder = searchParams.get("folder")?.toUpperCase();
  const search = searchParams.get("search");
  const requestedLimit = parseInt(searchParams.get("limit") || "50", 10);
  const limit = Number.isFinite(requestedLimit) ? requestedLimit : 50;
  const cursor = searchParams.get("cursor");
  const unread = searchParams.get("unread") === "true";
  const hasAttachments = searchParams.get("hasAttachments") === "true";
  const label = searchParams.get("label");
  // One entry per conversation instead of one per message.
  const conversations = searchParams.get("conversations") === "1";
  // Archived mailboxes are left out unless asked for.
  const scope = searchParams.get("scope") === "archived" ? "archived" : "active";
  const normalizedDirection =
    direction === "inbound"
      ? "INBOUND"
      : direction === "outbound"
        ? "OUTBOUND"
        : null;
  if (folder && !LIST_FOLDERS.has(folder as MailboxListFolder)) {
    return NextResponse.json({ error: "Invalid folder" }, { status: 400 });
  }
  if (
    !scopeIdSchema.safeParse(accountId).success ||
    !scopeIdSchema.safeParse(domainId).success
  ) {
    return NextResponse.json({ error: "Invalid scope" }, { status: 400 });
  }
  const normalizedFolder = folder
    ? (folder as MailboxListFolder)
    : normalizedDirection === "OUTBOUND"
      ? "SENT"
      : normalizedDirection === "INBOUND"
        ? "INBOX"
        : null;

  try {
    return NextResponse.json(
      await listMailbox(ctx, {
        accountId,
        domainId,
        scope,
        direction: normalizedDirection,
        folder: normalizedFolder,
        search: search?.slice(0, 512) ?? null,
        timeZone: searchParams.get("timeZone"),
        cursor,
        unread,
        hasAttachments,
        label,
        conversations,
        limit: Math.min(100, Math.max(1, limit)),
      }),
    );
  } catch (error) {
    return internalErrorResponse("email_list_failed", error, {
    });
  }
}

// POST /api/emails — send an email
const sendEmailSchema = z.object({
  accountId: z.string().uuid(),
  to: z.array(z.string().email()).min(1),
  cc: z.array(z.string().email()).optional(),
  bcc: z.array(z.string().email()).optional(),
  subject: z.string().min(1),
  html: z.string().min(1),
  text: z.string().optional(),
});

export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const correlationId = requestCorrelationId(request);

  const body = await request.json();

  const parsed = sendEmailSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation error", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const queued = await queueOutboundMessage(ctx, {
      ...parsed.data,
      clientIdempotencyKey:
        request.headers.get("idempotency-key")?.trim() || crypto.randomUUID(),
    });
    return withCorrelationId(
      NextResponse.json(
        {
          data: {
            messageId: queued.messageId,
            deliveryAttemptId: queued.deliveryAttemptId,
            status: queued.status,
            idempotentReplay: queued.idempotentReplay,
          },
        },
        { status: queued.idempotentReplay ? 200 : 202 },
      ),
      correlationId,
    );
  } catch (error) {
    if (error instanceof OutboundCommandError) {
      return NextResponse.json(
        // A refusal for suppressed recipients names them: the sender gave them.
        { error: error.code, ...(error.suppressed.length ? { suppressed: error.suppressed } : {}) },
        {
          status:
            error.code === "SENDING_ACCOUNT_NOT_FOUND" ||
            error.code === "PARENT_MESSAGE_NOT_FOUND"
              ? 404
              : 409,
        },
      );
    }
    return internalErrorResponse("email_queue_failed", error, {
    });
  }
}
