import crypto from "node:crypto";
import type { RequestContext } from "@/platform/context";
import { getInstallId } from "@/platform/config/install";
import { prisma } from "@/platform/db/prisma";
import { configuredMailBucket, deleteMailObject, putMailObject, readMailObject } from "@/platform/storage/mail-objects";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import { normalizeMailboxAddress } from "@/modules/inbound";
import {
  OutboundCommandError,
  queueOutboundMessage,
  type CopiedAttachmentInput,
} from "@/modules/outbound";
import {
  FORWARD_HEADER,
  forwardBlock,
  forwardChain,
  forwardMark,
} from "@/modules/routing/domain/routing";

export type ForwardResult =
  | { status: "queued"; messageId: string }
  | { status: "skipped"; reason: ForwardSkip };

export type ForwardSkip =
  | "RULE_CHANGED"
  | "MESSAGE_GONE"
  | "LOOP"
  | "TOO_MANY_HOPS"
  | "CANNOT_SEND"
  /** The forward address is on the suppression list. */
  | "SUPPRESSED";


/** Characters that would break a display name in a From header. */
function headerSafeName(value: string) {
  return value.replace(/["<>,;\\\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

/** "Anna Lindqvist via Bat Labs": who wrote it, and through which address. */
export function forwardSenderName(
  originalFrom: string | null,
  account: { emailAddress: string; displayName: string | null },
) {
  const named = originalFrom?.match(/^\s*"?([^"<]*?)"?\s*<[^<>]+>\s*$/)?.[1]?.trim();
  const sender = named || normalizeMailboxAddress(originalFrom ?? "") || "Someone";
  return headerSafeName(`${sender} via ${account.displayName || account.emailAddress}`);
}

/**
 * Forwards one received message as a rule asked: the same subject,
 * text, HTML and clean attachments, sent from the rule's address through the
 * normal send path (so it is filed in Sent, retried and tracked like any
 * other), with Reply-To the original sender. The forward chain header goes
 * with it, and the loop guard is checked again here. Idempotent per message
 * and rule.
 */
export async function forwardMessage(ctx: RequestContext, input: {
  messageId: string;
  ruleId: string;
}): Promise<ForwardResult> {
  const skip = async (reason: ForwardSkip): Promise<ForwardResult> => {
    await appendAuditEvent(prisma, ctx, {
      action: "mail.forward.skip",
      targetType: "message",
      targetId: input.messageId,
      reasonCode: reason,
      safeMetadata: { ruleId: input.ruleId },
    });
    return { status: "skipped", reason };
  };

  // The rule as it is now: one removed, turned off or changed to another
  // action meanwhile forwards nothing.
  const rule = await prisma.routingRule.findFirst({
    where: { id: input.ruleId, action: "FORWARD", enabled: true },
    select: { accountId: true, forwardTo: true },
  });
  if (!rule?.accountId || !rule.forwardTo) return skip("RULE_CHANGED");

  const message = await prisma.message.findFirst({
    where: {
      id: input.messageId,
      direction: "INBOUND",
      status: "READY",
      purgeRequestedAt: null,
    },
    include: {
      attachments: { orderBy: { partOrdinal: "asc" } },
      storageObjects: true,
      recipients: { where: { type: "REPLY_TO" }, orderBy: { ordinal: "asc" } },
    },
  });
  if (!message) return skip("MESSAGE_GONE");

  const headers =
    message.headers && typeof message.headers === "object" && !Array.isArray(message.headers)
      ? Object.fromEntries(
          Object.entries(message.headers).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : {};
  const chain = forwardChain(headers);
  const blocked = forwardBlock(chain, getInstallId());
  if (blocked) return skip(blocked);

  const account = await prisma.account.findFirst({
    where: { id: rule.accountId },
    select: { emailAddress: true, displayName: true },
  });
  if (!account) return skip("CANNOT_SEND");

  const objects = message.storageObjects.filter((object) => object.state === "AVAILABLE");
  const htmlObject = objects.find((object) => object.kind === "HTML_BODY");
  const html = htmlObject
    ? new TextDecoder().decode(await readMailObject({ bucket: "bodies", key: htmlObject.objectKey }))
    : null;

  // Only files the scanner passed travel on (or, with no scanner configured,
  // that weren't scanned); each gets its own copy, so the forward and
  // the original are purged independently.
  const copies: CopiedAttachmentInput[] = [];
  for (const attachment of message.attachments) {
    if (attachment.scanStatus !== "CLEAN" && attachment.scanStatus !== "UNSCANNED") continue;
    const object = objects.find(
      (candidate) => candidate.attachmentId === attachment.id && candidate.kind === "ATTACHMENT",
    );
    if (!object) continue;
    const bytes = await readMailObject({ bucket: "attachments", key: object.objectKey });
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    if (attachment.sha256 && sha256 !== attachment.sha256) continue;
    const objectKey = `forwards/${input.messageId}/${input.ruleId}/${attachment.id}`;
    const contentType =
      attachment.detectedContentType ?? attachment.declaredContentType ?? "application/octet-stream";
    await putMailObject({ bucket: "attachments", key: objectKey, bytes, contentType });
    copies.push({
      scanStatus: attachment.scanStatus,
      riskReasons: attachment.riskCheckedAt ? attachment.riskReasons : null,
      filename: attachment.filename ?? "attachment",
      declaredContentType: attachment.declaredContentType,
      detectedContentType: attachment.detectedContentType,
      sizeBytes: BigInt(bytes.byteLength),
      sha256,
      bucket: configuredMailBucket("attachments"),
      objectKey,
    });
  }

  // Replies go to whoever the original asked them to go to.
  const replyTo = [
    ...new Set(
      (message.recipients.length
        ? message.recipients.map((recipient) => recipient.address)
        : [message.fromAddress ?? ""]
      )
        .map(normalizeMailboxAddress)
        .filter((address): address is string => Boolean(address)),
    ),
  ];
  try {
    const queued = await queueOutboundMessage(ctx, {
      accountId: rule.accountId,
      to: [rule.forwardTo],
      replyTo,
      subject: message.subject ?? "",
      text: message.textBody ?? (html ? null : ""),
      html,
      clientIdempotencyKey: `forward:${input.messageId}:${input.ruleId}`,
      threadId: message.threadId,
      copiedAttachments: copies,
      fromName: forwardSenderName(message.fromAddress, account),
      extraHeaders: {
        [FORWARD_HEADER]: [...chain, forwardMark(getInstallId())].join(", "),
      },
    });
    return { status: "queued", messageId: queued.messageId };
  } catch (error) {
    if (error instanceof OutboundCommandError && error.code === "RECIPIENT_SUPPRESSED") {
      // The forward address bounced for good or complained: never sent again
      // until the owner takes it off the list.
      for (const copy of copies) {
        await deleteMailObject({ bucket: "attachments", key: copy.objectKey }).catch(() => {});
      }
      return skip("SUPPRESSED");
    }
    if (
      error instanceof OutboundCommandError &&
      ["SENDING_ACCOUNT_NOT_FOUND", "IDEMPOTENCY_CONFLICT"].includes(error.code)
    ) {
      // The address can't send (turned off, its domain stopped sending), or
      // the rule changed after an earlier attempt queued it: nothing more.
      if (error.code === "SENDING_ACCOUNT_NOT_FOUND") {
        for (const copy of copies) {
          await deleteMailObject({ bucket: "attachments", key: copy.objectKey }).catch(() => {});
        }
      }
      return skip("CANNOT_SEND");
    }
    throw error;
  }
}
