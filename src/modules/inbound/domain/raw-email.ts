import PostalMime, { type Address, type Email } from "postal-mime";
import {
  normalizeMailboxAddress,
  parseReferenceHeader,
} from "@/modules/inbound/domain/inbound-normalization";

/** Header values kept on the message, capped so one email can't bloat a row. */
const MAX_STORED_HEADER_BYTES = 64 * 1024;
/** Inline images are written into the display HTML up to these sizes. */
const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_INLINE_TOTAL_BYTES = 10 * 1024 * 1024;

export interface ParsedAttachment {
  /** Place among the email's attachments; stable across re-parses. */
  ordinal: number;
  filename: string;
  contentType: string | null;
  disposition: "ATTACHMENT" | "INLINE" | "UNKNOWN";
  contentId: string | null;
  bytes: Uint8Array;
}

export interface ParsedInboundEmail {
  rfcMessageId: string | null;
  inReplyTo: string | null;
  references: string[];
  /** "Name <address>" or the bare address, as the rest of the app shows it. */
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string[];
  subject: string | null;
  date: Date | null;
  text: string | null;
  /** The HTML part as sent, with `cid:` references intact. */
  html: string | null;
  headers: Record<string, string>;
  /** Every Authentication-Results header, topmost first. */
  authenticationResults: string[];
  attachments: ParsedAttachment[];
}

export class RawEmailError extends Error {
  constructor(public readonly code: "RAW_SOURCE_UNPARSEABLE") {
    super(code);
    this.name = "RawEmailError";
  }
}

function quoteName(name: string) {
  return /[(),.:;<>@[\\\]"]/.test(name)
    ? `"${name.replace(/["\\]/g, "\\$&")}"`
    : name;
}

export function formatMailbox(mailbox: { name?: string; address?: string }) {
  const address = mailbox.address?.trim() ?? "";
  const name = mailbox.name?.trim() ?? "";
  if (!address) return name;
  return name ? `${quoteName(name)} <${address}>` : address;
}

function flatten(addresses: Address[] | undefined): string[] {
  return (addresses ?? []).flatMap((address) =>
    address.group
      ? address.group.map(formatMailbox)
      : [formatMailbox(address)],
  ).filter((value) => normalizeMailboxAddress(value) !== null);
}

function headerRecord(email: Email): Record<string, string> {
  const record: Record<string, string> = {};
  let size = 0;
  for (const header of email.headers) {
    const add = header.key.length + header.value.length;
    if (size + add > MAX_STORED_HEADER_BYTES) break;
    size += add;
    record[header.key] = record[header.key]
      ? `${record[header.key]}\n${header.value}`
      : header.value;
  }
  return record;
}

function toBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === "string") return new TextEncoder().encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

function bareContentId(value: string | undefined) {
  const trimmed = value?.trim().replace(/^<|>$/g, "") ?? "";
  return trimmed || null;
}

function parsedDate(value: string | undefined) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Parses the original RFC 5322 bytes; the bytes themselves are kept as they are. */
export async function parseRawEmail(bytes: Uint8Array): Promise<ParsedInboundEmail> {
  let email: Email;
  try {
    email = await PostalMime.parse(bytes, {
      attachmentEncoding: "arraybuffer",
      maxNestingDepth: 64,
    });
  } catch {
    throw new RawEmailError("RAW_SOURCE_UNPARSEABLE");
  }
  const references = parseReferenceHeader(email.references ?? null);
  const inReplyTo =
    parseReferenceHeader(email.inReplyTo ?? null).at(0) ?? references.at(-1) ?? null;
  const from =
    (email.from && !email.from.group ? formatMailbox(email.from) : "") ||
    (email.sender && !email.sender.group ? formatMailbox(email.sender) : "") ||
    email.returnPath?.trim() ||
    "unknown@invalid";
  return {
    rfcMessageId: email.messageId?.trim() || null,
    inReplyTo,
    references,
    from,
    to: flatten(email.to),
    cc: flatten(email.cc),
    bcc: flatten(email.bcc),
    replyTo: flatten(email.replyTo),
    subject: email.subject ?? null,
    date: parsedDate(email.date),
    text: email.text ?? null,
    html: email.html ?? null,
    headers: headerRecord(email),
    authenticationResults: email.headers
      .filter((header) => header.key === "authentication-results")
      .map((header) => header.value),
    attachments: email.attachments.map((attachment, ordinal) => ({
      ordinal,
      filename: attachment.filename?.trim() || `attachment-${ordinal + 1}`,
      contentType: attachment.mimeType || null,
      disposition:
        attachment.disposition === "inline"
          ? "INLINE"
          : attachment.disposition === "attachment"
            ? "ATTACHMENT"
            : "UNKNOWN",
      contentId: bareContentId(attachment.contentId),
      bytes: toBytes(attachment.content),
    })),
  };
}

/**
 * The HTML the reading pane shows: inline images (`cid:`) become `data:`
 * images, as providers used to hand them over, so they appear without any
 * remote load. Only images, and only up to a size; the rest stay as `cid:`.
 */
export function displayHtml(email: ParsedInboundEmail): string | null {
  if (!email.html) return null;
  const images = new Map<string, ParsedAttachment>();
  for (const attachment of email.attachments) {
    if (
      attachment.contentId &&
      /^image\/[a-z0-9.+-]+$/i.test(attachment.contentType ?? "") &&
      attachment.bytes.byteLength <= MAX_INLINE_IMAGE_BYTES
    ) {
      images.set(attachment.contentId.toLowerCase(), attachment);
    }
  }
  if (images.size === 0) return email.html;
  let budget = MAX_INLINE_TOTAL_BYTES;
  const cache = new Map<string, string>();
  return email.html.replace(/cid:([^"'\s)>]+)/gi, (match, id: string) => {
    // A broken reference stays as it is; it never stops the email.
    let key: string;
    try {
      key = decodeURIComponent(id).toLowerCase();
    } catch {
      key = id.toLowerCase();
    }
    const cached = cache.get(key);
    if (cached) return cached;
    const image = images.get(key);
    if (!image || image.bytes.byteLength > budget) return match;
    budget -= image.bytes.byteLength;
    const uri = `data:${image.contentType};base64,${Buffer.from(image.bytes).toString("base64")}`;
    cache.set(key, uri);
    return uri;
  });
}
