import type { ProviderDnsRecord } from "@/platform/email-providers/mail-provider";

export type DnsRecordAction = "CREATE" | "UPDATE" | "UNCHANGED" | "CONFLICT";

export type DnsRecordPlan = {
  action: DnsRecordAction;
  type: string;
  name: string;
  content: string;
  priority: number | null;
  /** UPDATE: what the record holds now, when its value changes. */
  before?: string;
};

export type DnsReconciliationPlan = {
  provider: "cloudflare";
  zoneName: string;
  records: DnsRecordPlan[];
};

/**
 * A record a domain in use asks for: never deleted,
 * and its SPF terms never taken out. Its name is read against its own
 * domain.
 */
export type ProtectedDnsRecord = {
  type: string;
  name: string;
  value: string;
  priority: number | null;
  domainName: string;
};

/**
 * One write batmail made to a DNS record, or a record it found already
 * right. Kept, so cleanup can undo exactly that.
 */
export type DnsRecordChange = {
  action: "CREATED" | "MODIFIED" | "ADOPTED";
  zoneId: string;
  recordId: string;
  type: string;
  /** The full name. */
  name: string;
  /** MODIFIED: the record before batmail changed it. */
  contentBefore: string | null;
  priorityBefore: number | null;
  /** What batmail left the record as. */
  contentSet: string;
  prioritySet: number | null;
};

/** A change batmail may undo (created or modified), oldest last. */
export type UndoableDnsChange = Omit<DnsRecordChange, "action"> & {
  id: string;
  action: "CREATED" | "MODIFIED";
};

/**
 * What undoing one change does to the live zone: DELETE a record
 * batmail created, REVERT one it changed to its earlier value, or
 * nothing: GONE (already), CHANGED (not as batmail left it), NEEDED (a
 * domain in use needs it), UNREACHABLE (the zone isn't where it was).
 */
export type DnsUndoStep = {
  id: string;
  action: "DELETE" | "REVERT" | "GONE" | "CHANGED" | "NEEDED" | "UNREACHABLE";
  type: string;
  name: string;
  /** The record as it is now (or as batmail set it, when it can't be read). */
  content: string;
  priority: number | null;
  /** REVERT: what it goes back to. */
  newContent?: string;
  newPriority?: number | null;
  /** SPF: the terms batmail added, which a revert takes out. */
  removes?: string[];
  /** Applying: done (or already gone). */
  done?: boolean;
};

export type DnsUndoPlan = {
  provider: "cloudflare";
  zoneName: string | null;
  steps: DnsUndoStep[];
};

const SPF_ALL = /^[+?~-]?all$/i;

function spfTerms(value: string) {
  return value.trim().replace(/^"|"$/g, "").split(/\s+/).filter(Boolean);
}

export function isSpfValue(value: string) {
  return spfTerms(value)[0]?.toLowerCase() === "v=spf1";
}

/** An SPF record's mechanisms, without the version and the ending `all`. */
export function spfMechanisms(value: string) {
  return spfTerms(value)
    .slice(1)
    .filter((term) => !SPF_ALL.test(term));
}

/**
 * Merges a provider's SPF mechanisms into a live SPF record: the
 * ones it lacks go in before the record's ending `all`, which stays as the
 * owner set it. Returns null when nothing is missing.
 */
export function spfWith(live: string, asked: string): { content: string; adds: string[] } | null {
  const liveTerms = spfTerms(live);
  if (liveTerms[0]?.toLowerCase() !== "v=spf1" || !isSpfValue(asked)) return null;
  const have = new Set(liveTerms.map((term) => term.toLowerCase()));
  const adds = spfMechanisms(asked).filter((term) => !have.has(term.toLowerCase()));
  if (adds.length === 0) return null;
  const ending = liveTerms.findIndex((term, index) => index > 0 && SPF_ALL.test(term));
  const at = ending === -1 ? liveTerms.length : ending;
  return { content: [...liveTerms.slice(0, at), ...adds, ...liveTerms.slice(at)].join(" "), adds };
}

/** SPF terms batmail added: in what it set, not in what was there before. */
export function spfAdded(before: string, set: string) {
  const had = new Set(spfMechanisms(before).map((term) => term.toLowerCase()));
  return spfMechanisms(set).filter((term) => !had.has(term.toLowerCase()));
}

function unquoted(value: string) {
  return value.trim().replace(/^"|"$/g, "");
}

export function isDmarcValue(value: string) {
  return /^v=DMARC1\s*(;|$)/i.test(unquoted(value));
}

/** A DMARC record's policy (`p=`), lowercased; null when it has none. */
export function dmarcPolicy(value: string) {
  const tag = unquoted(value)
    .split(";")
    .map((part) => part.split("="))
    .find(([key, ...rest]) => key?.trim().toLowerCase() === "p" && rest.length > 0);
  return tag ? tag.slice(1).join("=").trim().toLowerCase() : null;
}

/**
 * A live DMARC record raised to the asked policy: only a record that
 * watches (`p=none`) changes, and only its policy; every other tag stays
 * as the owner set it. Null: leave the record as it is.
 */
export function dmarcWith(live: string, asked: string) {
  const policy = dmarcPolicy(asked);
  if (dmarcPolicy(live) !== "none" || !policy || policy === "none") return null;
  return unquoted(live).replace(/(^|;)(\s*)p(\s*)=(\s*)none(?=\s*(;|$))/i, `$1$2p$3=$4${policy}`);
}

export class DnsProviderError extends Error {
  constructor(
    public readonly code:
      | "INVALID_CREDENTIAL"
      | "INSUFFICIENT_PERMISSION"
      | "ZONE_NOT_FOUND"
      | "CONFLICT"
      | "TEMPORARY"
      | "REJECTED",
    public readonly retryable: boolean,
  ) {
    super(code);
    this.name = "DnsProviderError";
  }
}

export interface DnsProvider {
  readonly name: "cloudflare";
  preview(
    domainName: string,
    records: readonly ProviderDnsRecord[],
  ): Promise<DnsReconciliationPlan>;
  /** Writes the plan; `remember` is told each write as it is made. */
  reconcile(
    domainName: string,
    records: readonly ProviderDnsRecord[],
    remember?: (change: DnsRecordChange) => Promise<void>,
  ): Promise<DnsReconciliationPlan>;
  /**
   * What undoing these changes would do, newest first; changes nothing.
   * Each is checked against the live record by its id, and nothing
   * `protect` holds is ever deleted or edited out.
   */
  planUndo(
    domainName: string,
    changes: readonly UndoableDnsChange[],
    protect?: readonly ProtectedDnsRecord[],
  ): Promise<DnsUndoPlan>;
  /** Undoes them, planned again against the live zone first. */
  applyUndo(
    domainName: string,
    changes: readonly UndoableDnsChange[],
    protect?: readonly ProtectedDnsRecord[],
  ): Promise<DnsUndoPlan>;
}
