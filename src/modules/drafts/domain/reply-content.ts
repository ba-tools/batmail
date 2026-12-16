import { createTranslator } from "use-intl/core";
import messages from "@/messages/en.json";
import { textToComposedHtml } from "@/modules/mail-content";

/** The longest original quoted or forwarded, in characters of plain text. */
export const MAX_QUOTED_TEXT = 200_000;

export type ReplyMode = "reply" | "replyAll" | "forward";

export type ParentForReply = {
  fromAddress: string;
  fromName: string | null;
  subject: string | null;
  textBody: string | null;
  sentAt: Date;
  recipients: Array<{ type: string; address: string; displayName?: string | null }>;
};

const t = createTranslator({ locale: "en", messages, namespace: "mail.quote" });

function prefixSubject(subject: string | null, prefix: "Re" | "Fwd") {
  const value = subject?.trim() || "";
  const existing = new RegExp(`^${prefix}:`, "i");
  return existing.test(value) ? value : `${prefix}: ${value}`.trim();
}

export function replySubject(subject: string | null, mode: ReplyMode) {
  return prefixSubject(subject, mode === "forward" ? "Fwd" : "Re");
}

function uniqueAddresses(addresses: string[], excluded: Set<string>) {
  const seen = new Set<string>();
  return addresses.filter((address) => {
    const normalized = address.trim().toLowerCase();
    if (!normalized || excluded.has(normalized) || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

/**
 * Who a reply goes to. The parent's Reply-To, when it names any address,
 * replaces its From; a reply all adds the parent's To recipients, and its Cc
 * as Cc. The replying address and repeats are left out. A forward starts
 * with no recipients.
 */
export function replyRecipients(
  parent: Pick<ParentForReply, "fromAddress" | "recipients">,
  mode: ReplyMode,
  ownAddress: string,
): Array<{ type: "TO" | "CC"; address: string }> {
  if (mode === "forward") return [];
  const own = new Set([ownAddress.trim().toLowerCase()]);
  const of = (type: string) =>
    parent.recipients.filter((recipient) => recipient.type === type).map((recipient) => recipient.address);
  const replyTo = of("REPLY_TO");
  const to = uniqueAddresses(replyTo.length > 0 ? replyTo : [parent.fromAddress], own);
  const allTo = mode === "replyAll" ? uniqueAddresses([...to, ...of("TO")], own) : to;
  const cc =
    mode === "replyAll"
      ? uniqueAddresses(of("CC"), new Set([...own, ...allTo.map((value) => value.toLowerCase())]))
      : [];
  return [
    ...allTo.map((address) => ({ type: "TO" as const, address })),
    ...cc.map((address) => ({ type: "CC" as const, address })),
  ];
}

function validTimeZone(timeZone: string | null | undefined) {
  if (!timeZone) return "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}

export function quoteDate(date: Date, timeZone?: string | null) {
  return new Intl.DateTimeFormat("en", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: validTimeZone(timeZone),
  }).format(date);
}

function person(name: string | null | undefined, address: string) {
  const cleanName = name?.replace(/[\r\n"<>]/g, "").trim();
  return cleanName ? `${cleanName} <${address}>` : address;
}

function escapeText(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function originalText(parent: ParentForReply) {
  return (parent.textBody ?? "").replace(/\r\n?/g, "\n").trim().slice(0, MAX_QUOTED_TEXT);
}

/**
 * The composer HTML a reply or forward starts with: an empty first line to
 * write on, then the original. A reply quotes it under an attribution line;
 * a forward carries it under the original's From, Date, Subject, To and Cc.
 * Plain text only: the original's own formatting, pictures and scripts never
 * reach the composer.
 */
export function replyBodyHtml(parent: ParentForReply, mode: ReplyMode, timeZone?: string | null): string {
  const text = originalText(parent);
  const date = quoteDate(parent.sentAt, timeZone);
  const sender = person(parent.fromName, parent.fromAddress);
  const body = text ? textToComposedHtml(text) : "";
  if (mode !== "forward") {
    const attribution = escapeText(t("attribution", { date, sender }));
    return `<p></p><p>${attribution}</p><blockquote>${body || "<p></p>"}</blockquote>`;
  }
  const list = (type: string) =>
    parent.recipients
      .filter((recipient) => recipient.type === type)
      .map((recipient) => person(recipient.displayName, recipient.address))
      .join(", ");
  const lines = [
    t("forwardHeader"),
    t("from", { value: sender }),
    t("date", { value: date }),
    t("subject", { value: parent.subject?.trim() || t("noSubject") }),
    ...(list("TO") ? [t("to", { value: list("TO") })] : []),
    ...(list("CC") ? [t("cc", { value: list("CC") })] : []),
  ].map(escapeText);
  return `<p></p><p>${lines.join("<br>")}</p>${body}`;
}
