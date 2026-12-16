import crypto from "node:crypto";

export type MimeAttachment = {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
  contentId?: string;
  inline?: boolean;
};

export type MimeEmail = {
  from: string;
  to: string[];
  subject: string;
  messageId: string;
  inReplyTo?: string;
  text: string;
  html?: string;
  attachments?: MimeAttachment[];
  headers?: Array<[string, string]>;
};

function base64Lines(bytes: Uint8Array) {
  return (Buffer.from(bytes).toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");
}

/** A raw RFC 5322 email, as a provider would hand over the original. */
export function buildRawEmail(email: MimeEmail): Uint8Array {
  const boundary = `b-${crypto.randomUUID()}`;
  const lines = [
    ...(email.headers ?? []).map(([name, value]) => `${name}: ${value}`),
    `From: ${email.from}`,
    `To: ${email.to.join(", ")}`,
    `Subject: ${email.subject}`,
    `Message-ID: ${email.messageId}`,
    ...(email.inReplyTo ? [`In-Reply-To: ${email.inReplyTo}`, `References: ${email.inReplyTo}`] : []),
    "Date: Sun, 15 Nov 2026 10:00:00 +0000",
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    email.text,
  ];
  if (email.html) {
    lines.push(`--${boundary}`, "Content-Type: text/html; charset=utf-8", "", email.html);
  }
  for (const attachment of email.attachments ?? []) {
    lines.push(
      `--${boundary}`,
      `Content-Type: ${attachment.contentType}; name="${attachment.filename}"`,
      `Content-Disposition: ${attachment.inline ? "inline" : "attachment"}; filename="${attachment.filename}"`,
      ...(attachment.contentId ? [`Content-ID: <${attachment.contentId}>`] : []),
      "Content-Transfer-Encoding: base64",
      "",
      base64Lines(attachment.bytes),
    );
  }
  lines.push(`--${boundary}--`, "");
  return new TextEncoder().encode(lines.join("\r\n"));
}

/**
 * The same email grown to exactly `size` bytes by lengthening its text
 * part, so a test can sit precisely at a provider's limit.
 */
export function rawEmailOfSize(email: MimeEmail, size: number): Uint8Array {
  const base = buildRawEmail(email).byteLength;
  const missing = size - base;
  if (missing < 0) throw new Error("The email is already larger than the target size");
  // Each filler line is 74 characters plus CRLF, joined after the text.
  const fullLines = Math.floor(missing / 76);
  let rest = missing - fullLines * 76;
  const filler: string[] = Array.from({ length: fullLines }, () => "x".repeat(74));
  let text = email.text;
  if (filler.length > 0) text += `\r\n${filler.join("\r\n")}`;
  if (rest > 0) {
    // A shorter last line: its CRLF plus `rest - 2` characters.
    if (rest < 2) {
      text = text.slice(0, -1) + "x".repeat(1 + rest);
      rest = 0;
    } else {
      text += `\r\n${"x".repeat(rest - 2)}`;
    }
  }
  const raw = buildRawEmail({ ...email, text });
  if (raw.byteLength !== size) {
    throw new Error(`Sized email is ${raw.byteLength} bytes, wanted ${size}`);
  }
  return raw;
}
