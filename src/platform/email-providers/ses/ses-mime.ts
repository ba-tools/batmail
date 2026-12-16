import crypto from "node:crypto";
import type { FrozenOutboundMessage } from "@/platform/email-providers/capabilities";

/**
 * Builds the raw RFC 5322 message SES sends (SESv2 `Content.Raw`). Bcc stays
 * in the envelope only, never in the headers.
 */

function encodeWord(value: string) {
  return /^[\x20-\x7e]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function headerSafe(value: string) {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function base64Lines(bytes: Uint8Array | string) {
  const data = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
  return (data.toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");
}

function quotedFilename(filename: string) {
  const safe = headerSafe(filename).replace(/["\\]/g, "_");
  return `"${encodeWord(safe)}"`;
}

/** Header names the frozen message may carry through; nothing else. */
const PASSED_HEADERS = new Set(["message-id", "in-reply-to", "references", "list-unsubscribe"]);

export function buildRawOutboundEmail(message: FrozenOutboundMessage, date = new Date()) {
  const boundary = () => `bat-${crypto.randomUUID()}`;
  const lines: string[] = [
    `From: ${headerSafe(message.from)}`,
    ...(message.to.length ? [`To: ${message.to.map(headerSafe).join(", ")}`] : []),
    ...(message.cc.length ? [`Cc: ${message.cc.map(headerSafe).join(", ")}`] : []),
    ...(message.replyTo.length ? [`Reply-To: ${message.replyTo.map(headerSafe).join(", ")}`] : []),
    `Subject: ${encodeWord(headerSafe(message.subject))}`,
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    ...Object.entries(message.headers)
      .filter(([name]) => PASSED_HEADERS.has(name.toLowerCase()))
      .map(([name, value]) => `${name}: ${headerSafe(value)}`),
    "MIME-Version: 1.0",
  ];

  const textPart = message.text ?? "";
  const body: string[] = [];
  const alternative = (into: string[]) => {
    if (message.html) {
      const alt = boundary();
      into.push(`Content-Type: multipart/alternative; boundary="${alt}"`, "");
      into.push(`--${alt}`, "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", base64Lines(textPart));
      into.push(`--${alt}`, "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64", "", base64Lines(message.html));
      into.push(`--${alt}--`);
    } else {
      into.push("Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", base64Lines(textPart));
    }
  };

  if (message.attachments.length === 0) {
    alternative(body);
  } else {
    const mixed = boundary();
    body.push(`Content-Type: multipart/mixed; boundary="${mixed}"`, "", `--${mixed}`);
    alternative(body);
    for (const attachment of message.attachments) {
      const type = (attachment.contentType ?? "application/octet-stream").replace(/[^\w.+/-]/g, "");
      body.push(
        `--${mixed}`,
        `Content-Type: ${type}; name=${quotedFilename(attachment.filename)}`,
        `Content-Disposition: attachment; filename=${quotedFilename(attachment.filename)}`,
        "Content-Transfer-Encoding: base64",
        "",
        base64Lines(attachment.bytes),
      );
    }
    body.push(`--${mixed}--`);
  }
  return new TextEncoder().encode([...lines, ...body, ""].join("\r\n"));
}
