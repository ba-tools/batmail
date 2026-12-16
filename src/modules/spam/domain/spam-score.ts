import type { RiskReason } from "@/modules/attachments";
import { SEVERE_RISKS } from "@/modules/attachments";
import type { AuthResult } from "@/platform/email-providers/capabilities";

/**
 * Local spam scoring. Pure: everything it weighs is passed in. Each
 * signal adds or takes away points; at SPAM_THRESHOLD or more the copy goes
 * to Spam. The reasons are codes (shown to the owner in plain words), never
 * content.
 *
 * What it trusts: authentication only as recorded from the provider or a
 * trusted Authentication-Results header; a provider's spam verdict only when
 * it says spam (a sender can write a "passed" header themselves); and the
 * owner's own marks and correspondence, per address.
 */

export const SPAM_THRESHOLD = 5;

export const SPAM_REASONS = {
  // The provider and upstream filters.
  PROVIDER_SPAM: 6,
  PROVIDER_VIRUS: 10,
  UPSTREAM_SPAM_FLAG: 4,
  // Authentication (trusted results only).
  DMARC_FAIL: 4,
  SPF_FAIL: 1.5,
  SPF_SOFTFAIL: 0.5,
  DKIM_FAIL: 1,
  NOT_AUTHENTICATED: 1.5,
  DMARC_PASS: -1.5,
  DKIM_PASS: -0.5,
  // Who it claims to be.
  NAME_HAS_OTHER_ADDRESS: 3,
  BRAND_IMPERSONATION: 3,
  REPLY_TO_ELSEWHERE: 1,
  // What it asks for.
  DECEPTIVE_LINK: 3.5,
  IP_ADDRESS_LINK: 2,
  HTML_FORM: 2.5,
  CREDENTIAL_LURE: 2.5,
  MONEY_LURE: 2.5,
  URGENCY: 1,
  SHOUTING_SUBJECT: 1,
  MANY_EXCLAMATIONS: 1,
  RISKY_ATTACHMENT: 3.5,
  MACRO_ATTACHMENT: 2,
  // How it was put together.
  NO_MESSAGE_ID: 1,
  NO_DATE: 0.5,
  // The owner's mailbox: correspondence and their own marks.
  KNOWN_CONTACT: -5,
  RECEIVED_BEFORE: -1,
  SENDER_MARKED_SPAM: 7,
  SENDER_MARKED_NOT_SPAM: -8,
  DOMAIN_MARKED_SPAM: 3.5,
  DOMAIN_MARKED_NOT_SPAM: -3,
} as const;

export type SpamReason = keyof typeof SPAM_REASONS;

export interface SpamMessageSignals {
  /** "Name <address>" or the bare address. */
  from: string;
  replyTo: readonly string[];
  subject: string | null;
  text: string | null;
  html: string | null;
  /** Lower-case header names; repeated headers joined by newlines, topmost first. */
  headers: Readonly<Record<string, string>>;
  rfcMessageId: string | null;
  date: Date | null;
  authentication: {
    spf: AuthResult | null;
    dkim: AuthResult | null;
    dmarc: AuthResult | null;
    /** null: no trusted result, so authentication isn't weighed. */
    source: "provider" | "header" | null;
  };
  /** Each attachment's risk reasons. */
  attachmentRisks: ReadonlyArray<readonly RiskReason[]>;
}

export interface Marks {
  spamCount: number;
  hamCount: number;
}

/** What one address knows about the sender. */
export interface SpamMailboxSignals {
  contact: { sentCount: number; receivedCount: number } | null;
  address: Marks | null;
  domain: Marks | null;
}

export interface SpamScore {
  score: number;
  reasons: SpamReason[];
  isSpam: boolean;
}

/** The parts of a message the scorer reads that don't depend on the mailbox. */
export interface MessageAssessment {
  points: number;
  reasons: SpamReason[];
  /** Authentication failed outright: a known sender's name doesn't vouch for it. */
  forged: boolean;
}

const MAX_SCANNED_CHARS = 200_000;

function addressOf(mailbox: string): string | null {
  const match = mailbox.match(/<([^<>]+)>/);
  const candidate = (match?.[1] ?? mailbox).trim().toLowerCase();
  return /^[^@\s]+@[^@\s]+$/.test(candidate) ? candidate : null;
}

function nameOf(mailbox: string): string {
  const index = mailbox.lastIndexOf("<");
  if (index <= 0) return "";
  return mailbox.slice(0, index).trim().replace(/^"|"$/g, "");
}

export function domainOf(address: string | null): string | null {
  const domain = address?.split("@")[1]?.toLowerCase().replace(/\.$/, "");
  return domain || null;
}

/** The last two labels (three under a two-letter second level like co.uk): good enough to compare owners. */
export function baseDomain(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".").filter(Boolean);
  if (labels.length <= 2) return labels.join(".");
  const second = labels.at(-2)!;
  const twoPartSuffix = labels.at(-1)!.length === 2 && ["co", "com", "net", "org", "gov", "ac", "edu"].includes(second);
  return labels.slice(twoPartSuffix ? -3 : -2).join(".");
}

function sameOwner(a: string, b: string) {
  return baseDomain(a) === baseDomain(b);
}

/** The first (topmost, so added by the receiving side) value of a header. */
function topmost(headers: SpamMessageSignals["headers"], name: string) {
  return headers[name]?.split("\n")[0]?.trim() ?? null;
}

const BRANDS: Record<string, readonly string[]> = {
  paypal: ["paypal"],
  microsoft: ["microsoft", "office", "outlook", "live", "hotmail", "sharepoint", "onedrive"],
  "office 365": ["microsoft", "office", "outlook"],
  "microsoft 365": ["microsoft", "office", "outlook"],
  outlook: ["microsoft", "outlook", "office"],
  onedrive: ["microsoft", "onedrive", "sharepoint"],
  sharepoint: ["microsoft", "sharepoint"],
  apple: ["apple", "icloud"],
  icloud: ["apple", "icloud"],
  amazon: ["amazon"],
  netflix: ["netflix"],
  dhl: ["dhl"],
  fedex: ["fedex"],
  docusign: ["docusign"],
  "wells fargo": ["wellsfargo"],
  chase: ["chase"],
  "bank of america": ["bankofamerica", "bofa"],
  hsbc: ["hsbc"],
  google: ["google", "youtube", "gmail"],
  gmail: ["google", "gmail"],
  facebook: ["facebook", "facebookmail", "meta"],
  instagram: ["instagram", "facebookmail", "meta"],
  linkedin: ["linkedin"],
  coinbase: ["coinbase"],
  binance: ["binance"],
  metamask: ["metamask"],
};

const CREDENTIAL_LURES = [
  /\bverify your (?:account|identity|mailbox)\b/,
  /\bconfirm your (?:identity|account|password|credentials)\b/,
  /\baccount (?:has been |will be |is )?(?:suspended|locked|disabled|limited|restricted|deactivated|on hold)\b/,
  /\bunusual (?:sign[- ]?in|login|log[- ]?in) (?:activity|attempt)/,
  /\bupdate your (?:payment|billing|bank|card) (?:details|information|info|method)\b/,
  /\byour password (?:will )?(?:expire|expires|has expired)\b/,
  /\bmailbox (?:is )?(?:full|over (?:its )?quota)\b/,
  /\b(?:re-?)?validate your (?:mailbox|account|email)\b/,
  /\bsign in to (?:avoid|prevent|restore)\b/,
];

const MONEY_LURES = [
  /\bgift ?cards?\b/,
  /\bwire transfer\b/,
  /\b(?:bitcoin|btc|crypto(?:currency)?) (?:wallet|address|payment|investment)\b/,
  /\byou (?:have|'ve) won\b/,
  /\b(?:lottery|jackpot|sweepstakes)\b/,
  /\b(?:inheritance|next of kin|beneficiary of)\b/,
  /\bclaim your (?:prize|reward|funds|refund)\b/,
  /\bguaranteed (?:returns?|profits?|income)\b/,
  /\b(?:double|triple) your (?:money|investment|bitcoin)\b/,
];

const URGENCY = [
  /\bwithin (?:24|48|12) hours\b/,
  /\bimmediate(?:ly)? action\b/,
  /\b(?:final|last) (?:notice|warning|reminder)\b/,
  /\bact now\b/,
  /\burgent(?:ly)?\b/,
  /\bfailure to (?:comply|respond|verify)\b/,
];

function stripHtml(html: string) {
  return html
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ");
}

function hostOf(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const SHOWN_DOMAIN = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#]\S*)?$/i;

/** Links whose visible text names one site and whose target is another. */
function linkSignals(html: string | null, text: string | null) {
  let deceptive = false;
  let ipLink = false;
  if (html) {
    const anchors = html.slice(0, MAX_SCANNED_CHARS).matchAll(/<a\b[^>]*?\bhref\s*=\s*(["']?)([^"'\s>]+)\1[^>]*>([\s\S]*?)<\/a\s*>/gi);
    for (const [, , href, inner] of anchors) {
      const target = hostOf(href);
      if (!target) continue;
      if (IPV4.test(target)) ipLink = true;
      const shown = stripHtml(inner).trim();
      const shownHost = shown.match(SHOWN_DOMAIN)?.[1]?.toLowerCase();
      if (shownHost && !sameOwner(shownHost, target)) deceptive = true;
    }
  }
  if (text && /\bhttps?:\/\/\d{1,3}(?:\.\d{1,3}){3}\b/.test(text.slice(0, MAX_SCANNED_CHARS))) ipLink = true;
  return { deceptive, ipLink };
}

function anyMatch(patterns: readonly RegExp[], text: string) {
  return patterns.some((pattern) => pattern.test(text));
}

/** The message's own signals: the same for every address it lands in. */
export function assessMessage(signals: SpamMessageSignals): MessageAssessment {
  const reasons = new Set<SpamReason>();
  const fromAddress = addressOf(signals.from);
  const fromDomain = domainOf(fromAddress);

  // Provider and upstream verdicts: only "spam" is believed.
  if (/^fail$/i.test(topmost(signals.headers, "x-ses-spam-verdict") ?? "")) reasons.add("PROVIDER_SPAM");
  if (/^fail$/i.test(topmost(signals.headers, "x-ses-virus-verdict") ?? "")) reasons.add("PROVIDER_VIRUS");
  if (
    /^yes\b/i.test(topmost(signals.headers, "x-spam-flag") ?? "") ||
    /^yes\b/i.test(topmost(signals.headers, "x-spam-status") ?? "")
  ) {
    reasons.add("UPSTREAM_SPAM_FLAG");
  }

  const auth = signals.authentication;
  let forged = false;
  if (auth.source) {
    if (auth.dmarc === "fail") reasons.add("DMARC_FAIL");
    if (auth.spf === "fail") reasons.add("SPF_FAIL");
    if (auth.spf === "softfail") reasons.add("SPF_SOFTFAIL");
    if (auth.dkim === "fail") reasons.add("DKIM_FAIL");
    if (auth.dmarc === "pass") reasons.add("DMARC_PASS");
    if (auth.dkim === "pass") reasons.add("DKIM_PASS");
    if (auth.spf !== "pass" && auth.dkim !== "pass" && auth.dmarc !== "pass") reasons.add("NOT_AUTHENTICATED");
    forged = auth.dmarc === "fail" || (auth.dmarc !== "pass" && auth.spf === "fail" && auth.dkim !== "pass");
  }

  const name = nameOf(signals.from).toLowerCase();
  const namedAddress = name.match(/[^\s<>"'@]+@([a-z0-9.-]+\.[a-z]{2,})/i)?.[1];
  if (namedAddress && (!fromDomain || !sameOwner(namedAddress, fromDomain))) {
    reasons.add("NAME_HAS_OTHER_ADDRESS");
  }
  if (name && fromDomain) {
    const squashedDomain = baseDomain(fromDomain).replace(/[^a-z0-9]/g, "");
    for (const [brand, owners] of Object.entries(BRANDS)) {
      if (!new RegExp(`(^|[^a-z])${brand}([^a-z]|$)`).test(name)) continue;
      if (!owners.some((owner) => squashedDomain.includes(owner))) {
        reasons.add("BRAND_IMPERSONATION");
        break;
      }
    }
  }
  const replyDomains = signals.replyTo.map((entry) => domainOf(addressOf(entry))).filter(Boolean) as string[];
  if (fromDomain && replyDomains.some((domain) => !sameOwner(domain, fromDomain))) {
    reasons.add("REPLY_TO_ELSEWHERE");
  }

  const links = linkSignals(signals.html, signals.text);
  if (links.deceptive) reasons.add("DECEPTIVE_LINK");
  if (links.ipLink) reasons.add("IP_ADDRESS_LINK");
  if (signals.html && /<form\b/i.test(signals.html.slice(0, MAX_SCANNED_CHARS))) reasons.add("HTML_FORM");

  const words = [
    signals.subject ?? "",
    (signals.text ?? "").slice(0, MAX_SCANNED_CHARS),
    signals.html ? stripHtml(signals.html.slice(0, MAX_SCANNED_CHARS)) : "",
  ]
    .join(" ")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ");
  if (anyMatch(CREDENTIAL_LURES, words)) reasons.add("CREDENTIAL_LURE");
  if (anyMatch(MONEY_LURES, words)) reasons.add("MONEY_LURE");
  if (anyMatch(URGENCY, words)) reasons.add("URGENCY");

  const subject = signals.subject ?? "";
  const letters = subject.replace(/[^\p{L}]/gu, "");
  if (letters.length >= 12 && letters.replace(/[^\p{Lu}]/gu, "").length / letters.length >= 0.7) {
    reasons.add("SHOUTING_SUBJECT");
  }
  if ((subject.match(/!/g) ?? []).length >= 3) reasons.add("MANY_EXCLAMATIONS");

  const risks = signals.attachmentRisks.flat();
  if (risks.some((risk) => SEVERE_RISKS.has(risk))) reasons.add("RISKY_ATTACHMENT");
  if (risks.includes("MACROS")) reasons.add("MACRO_ATTACHMENT");

  if (!signals.rfcMessageId) reasons.add("NO_MESSAGE_ID");
  if (!signals.date) reasons.add("NO_DATE");

  const ordered = (Object.keys(SPAM_REASONS) as SpamReason[]).filter((reason) => reasons.has(reason));
  return { points: total(ordered), reasons: ordered, forged };
}

function total(reasons: readonly SpamReason[]) {
  return reasons.reduce((sum, reason) => sum + SPAM_REASONS[reason], 0);
}

function leaning(marks: Marks | null): "spam" | "ham" | null {
  if (!marks) return null;
  if (marks.spamCount > marks.hamCount) return "spam";
  if (marks.hamCount > marks.spamCount) return "ham";
  return null;
}

/** One address's score for a message. */
export function scoreForMailbox(message: MessageAssessment, mailbox: SpamMailboxSignals): SpamScore {
  const reasons = new Set<SpamReason>(message.reasons);
  // The owner's own marks win over everything they know about the sender,
  // and the address's marks over its domain's.
  const address = leaning(mailbox.address);
  if (address === "spam") reasons.add("SENDER_MARKED_SPAM");
  else if (address === "ham" && !message.forged) reasons.add("SENDER_MARKED_NOT_SPAM");
  else if (!address) {
    const domain = leaning(mailbox.domain);
    // A domain needs two marks either way, so one mistake doesn't tar it.
    if (domain === "spam" && mailbox.domain!.spamCount >= 2) reasons.add("DOMAIN_MARKED_SPAM");
    else if (domain === "ham" && mailbox.domain!.hamCount >= 2 && !message.forged) {
      reasons.add("DOMAIN_MARKED_NOT_SPAM");
    }
  }
  // Someone this address writes to; a forged From doesn't borrow that trust.
  if (!message.forged && address !== "spam" && mailbox.contact) {
    if (mailbox.contact.sentCount > 0) reasons.add("KNOWN_CONTACT");
    else if (mailbox.contact.receivedCount >= 2) reasons.add("RECEIVED_BEFORE");
  }
  const ordered = (Object.keys(SPAM_REASONS) as SpamReason[]).filter((reason) => reasons.has(reason));
  const score = Math.round(total(ordered) * 10) / 10;
  return { score, reasons: ordered, isSpam: score >= SPAM_THRESHOLD };
}

/** The sender's reputation keys: their address and its domain. */
export function reputationKeys(from: string): { address: string; domain: string } | null {
  const address = addressOf(from);
  const domain = domainOf(address);
  if (!address || !domain || !/^[a-z0-9.-]+$/.test(domain)) return null;
  return { address, domain };
}
