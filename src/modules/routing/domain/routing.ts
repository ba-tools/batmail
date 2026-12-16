import crypto from "node:crypto";
import { normalizeMailboxAddress } from "@/modules/inbound";

/**
 * Routing: where mail to a domain goes. Pure, so the worker, the admin
 * "try an address" check and the tests use the same decision.
 *
 * For each recipient on the domain, the first enabled rule that matches
 * decides (in order); with none, the address it was sent to, then an alias,
 * then the domain's catch-all. A rule that names an address no longer in use
 * is passed over, as if it didn't match.
 */

export type RoutingActionName = "DELIVER" | "FORWARD" | "REJECT";

export interface RoutingAddress {
  id: string;
  emailAddress: string;
}

export interface RoutingAlias {
  emailAddress: string;
  accountId: string;
}

export interface RoutingRuleInput {
  id: string;
  enabled: boolean;
  matchRecipient: string | null;
  matchFrom: string | null;
  matchSubject: string | null;
  action: RoutingActionName;
  accountId: string | null;
  forwardTo: string | null;
  label: string | null;
  skipInbox: boolean;
}

export interface RoutingConfig {
  domainName: string;
  /** Addresses in use on the domain (not turned off, archived or deleted). */
  addresses: RoutingAddress[];
  aliases: RoutingAlias[];
  catchAllAccountId: string | null;
  /** In order. */
  rules: RoutingRuleInput[];
}

export interface RoutingMail {
  /** Envelope recipients: who the provider delivered the mail to. */
  recipients: string[];
  /** The From header as parsed: `Name <address>` or an address. */
  from: string | null;
  subject: string | null;
}

export type RecipientRoute =
  | { recipient: string; outcome: "deliver"; accountId: string; via: RouteVia; ruleId: string | null; label: string | null; skipInbox: boolean }
  | { recipient: string; outcome: "forward"; accountId: string; via: RouteVia; ruleId: string; forwardTo: string; sendingAccountId: string }
  | { recipient: string; outcome: "reject"; ruleId: string }
  | { recipient: string; outcome: "unmatched" };

export type RouteVia = "address" | "alias" | "catchAll" | "rule";

export interface Delivery {
  accountId: string;
  /** Inbox unless every route to this address skips it. */
  folder: "INBOX" | "ARCHIVE";
  labels: string[];
}

export interface Forward {
  ruleId: string;
  /** Kept in this address's mailbox too. */
  accountId: string;
}

export interface RoutingPlan {
  routes: RecipientRoute[];
  deliveries: Delivery[];
  forwards: Forward[];
}

const MAX_LABELS = 24;

/** `name@domain` in lower case, or null when it isn't on this domain. */
export function localPartOn(address: string, domainName: string): string | null {
  const normalized = address.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  if (at <= 0) return null;
  if (normalized.slice(at + 1) !== domainName.toLowerCase()) return null;
  return normalized.slice(0, at);
}

/** `*` matches any run of characters (none included); the rest literally. */
export function recipientPatternMatches(pattern: string, localPart: string): boolean {
  const expression = pattern
    .toLowerCase()
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\-]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${expression}$`).test(localPart);
}

/** Every word appears, in any case, in any order. */
export function wordsMatch(words: string, text: string | null): boolean {
  const haystack = (text ?? "").toLowerCase();
  return words
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}

function ruleMatches(rule: RoutingRuleInput, localPart: string, mail: RoutingMail) {
  if (!rule.enabled) return false;
  if (rule.matchRecipient && !recipientPatternMatches(rule.matchRecipient, localPart)) return false;
  if (rule.matchFrom && !wordsMatch(rule.matchFrom, mail.from)) return false;
  if (rule.matchSubject && !wordsMatch(rule.matchSubject, mail.subject)) return false;
  return true;
}

function baseTarget(
  config: RoutingConfig,
  address: string,
): { accountId: string; via: RouteVia } | null {
  const own = config.addresses.find((candidate) => candidate.emailAddress.toLowerCase() === address);
  if (own) return { accountId: own.id, via: "address" };
  const alias = config.aliases.find((candidate) => candidate.emailAddress === address);
  if (alias && config.addresses.some((candidate) => candidate.id === alias.accountId)) {
    return { accountId: alias.accountId, via: "alias" };
  }
  if (
    config.catchAllAccountId &&
    config.addresses.some((candidate) => candidate.id === config.catchAllAccountId)
  ) {
    return { accountId: config.catchAllAccountId, via: "catchAll" };
  }
  return null;
}

export function routeRecipient(
  config: RoutingConfig,
  recipient: string,
  mail: RoutingMail,
): RecipientRoute {
  // A provider may name a recipient as `Name <address>`.
  const address = normalizeMailboxAddress(recipient) ?? recipient.trim().toLowerCase();
  const localPart = localPartOn(address, config.domainName);
  if (localPart === null) return { recipient: address, outcome: "unmatched" };
  const inUse = (id: string | null) =>
    id !== null && config.addresses.some((candidate) => candidate.id === id);
  const base = baseTarget(config, address);
  for (const rule of config.rules) {
    if (!ruleMatches(rule, localPart, mail)) continue;
    if (rule.action === "REJECT") return { recipient: address, outcome: "reject", ruleId: rule.id };
    if (rule.accountId !== null && !inUse(rule.accountId)) continue;
    if (rule.action === "FORWARD") {
      // Forwarded mail is always kept: where it would have gone, or else in
      // the address the forward is sent from.
      return {
        recipient: address,
        outcome: "forward",
        accountId: base?.accountId ?? rule.accountId!,
        via: base?.via ?? "rule",
        ruleId: rule.id,
        forwardTo: rule.forwardTo!,
        sendingAccountId: rule.accountId!,
      };
    }
    const accountId = rule.accountId ?? base?.accountId ?? null;
    if (!accountId) continue;
    return {
      recipient: address,
      outcome: "deliver",
      accountId,
      via: rule.accountId ? "rule" : base!.via,
      ruleId: rule.id,
      label: rule.label,
      skipInbox: rule.skipInbox,
    };
  }
  if (!base) return { recipient: address, outcome: "unmatched" };
  return { recipient: address, outcome: "deliver", ...base, ruleId: null, label: null, skipInbox: false };
}

/**
 * Whether mail to this address may have somewhere to go: an address, an
 * alias, the catch-all, or a rule that files it somewhere. Asked before an
 * email is fetched, when its sender and subject aren't known yet.
 */
export function mayDeliver(config: RoutingConfig, recipient: string): boolean {
  const address = normalizeMailboxAddress(recipient) ?? recipient.trim().toLowerCase();
  const localPart = localPartOn(address, config.domainName);
  if (localPart === null) return false;
  if (baseTarget(config, address)) return true;
  return config.rules.some(
    (rule) =>
      rule.enabled &&
      rule.action !== "REJECT" &&
      rule.accountId !== null &&
      config.addresses.some((candidate) => candidate.id === rule.accountId) &&
      (!rule.matchRecipient || recipientPatternMatches(rule.matchRecipient, localPart)),
  );
}

export function planRouting(config: RoutingConfig, mail: RoutingMail): RoutingPlan {
  const recipients = [
    ...new Set(mail.recipients.map((value) => normalizeMailboxAddress(value) ?? value.trim().toLowerCase())),
  ];
  const routes = recipients.map((recipient) => routeRecipient(config, recipient, mail));
  const byAccount = new Map<string, { inbox: boolean; labels: Set<string> }>();
  const forwards = new Map<string, Forward>();
  for (const route of routes) {
    if (route.outcome !== "deliver" && route.outcome !== "forward") continue;
    const entry = byAccount.get(route.accountId) ?? { inbox: false, labels: new Set<string>() };
    if (route.outcome === "deliver") {
      if (!route.skipInbox) entry.inbox = true;
      if (route.label && entry.labels.size < MAX_LABELS) entry.labels.add(route.label);
    } else {
      entry.inbox = true;
      if (!forwards.has(route.ruleId)) forwards.set(route.ruleId, { ruleId: route.ruleId, accountId: route.accountId });
    }
    byAccount.set(route.accountId, entry);
  }
  return {
    routes,
    deliveries: [...byAccount].map(([accountId, entry]) => ({
      accountId,
      folder: entry.inbox ? "INBOX" : "ARCHIVE",
      labels: [...entry.labels].sort(),
    })),
    forwards: [...forwards.values()],
  };
}

/* ------------------------------------------------------------------------ */
/* The forwarding-loop guard.                                                */
/* ------------------------------------------------------------------------ */

/** Forwarded mail carries the chain of installs that forwarded it. */
export const FORWARD_HEADER = "X-Batmail-Forwarded";
/** No mail is forwarded more than this many times in a row. */
export const MAX_FORWARD_HOPS = 3;

/**
 * An install's mark in the chain: a hash of its INSTALL_ID, stable, not
 * secret, and saying nothing about the install beyond "the same one again".
 */
export function forwardMark(installId: string): string {
  return crypto.createHash("sha256").update(`batmail-forward:${installId}`).digest("hex").slice(0, 24);
}

/** The marks an arriving email carries, from any number of the header. */
export function forwardChain(headers: Record<string, string> | null | undefined): string[] {
  if (!headers) return [];
  const name = FORWARD_HEADER.toLowerCase();
  return Object.entries(headers)
    .filter(([key]) => key.toLowerCase() === name)
    .flatMap(([, value]) => value.split(/[\s,]+/))
    .filter((mark) => /^[0-9a-f]{24}$/.test(mark))
    .slice(0, 16);
}

export type ForwardBlock = "LOOP" | "TOO_MANY_HOPS" | null;

/**
 * Mail this install forwarded already comes back without being forwarded
 * again (it is still delivered), and no chain grows past MAX_FORWARD_HOPS.
 */
export function forwardBlock(chain: string[], installId: string): ForwardBlock {
  if (chain.includes(forwardMark(installId))) return "LOOP";
  if (chain.length >= MAX_FORWARD_HOPS) return "TOO_MANY_HOPS";
  return null;
}
