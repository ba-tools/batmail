/**
 * A domain's email authentication health: SPF, DKIM and DMARC, judged
 * from what DNS holds against what the sending provider asks for, with
 * findings the page turns into plain advice. Pure apart from the lookups,
 * which come in through `DnsLookup` (the tests use a fake DNS).
 */

export type CheckState = "GOOD" | "ATTENTION" | "PROBLEM" | "UNKNOWN" | "NOT_USED";
export type CheckName = "SPF" | "DKIM" | "DMARC";
export type Severity = "ok" | "info" | "attention" | "problem" | "unknown";

export const FINDING_CODES = [
  // SPF
  "SPF_OK",
  "SPF_PROVIDER_RETURN_PATH",
  "SPF_MISSING",
  "SPF_MULTIPLE",
  "SPF_PROVIDER_NOT_INCLUDED",
  "SPF_TOO_MANY_LOOKUPS",
  "SPF_ALLOWS_ANYONE",
  "SPF_NO_ALL",
  "SPF_LOOKUP_FAILED",
  // DKIM
  "DKIM_OK",
  "DKIM_MISSING",
  "DKIM_DIFFERENT",
  "DKIM_NOT_LISTED",
  "DKIM_LOOKUP_FAILED",
  // DMARC
  "DMARC_OK",
  "DMARC_MISSING",
  "DMARC_MULTIPLE",
  "DMARC_INVALID",
  "DMARC_MONITOR_ONLY",
  "DMARC_PARTIAL",
  "DMARC_NO_REPORTS",
  "DMARC_STRICT_SPF",
  "DMARC_WOULD_FAIL",
  "DMARC_LOOKUP_FAILED",
] as const;

export type FindingCode = (typeof FINDING_CODES)[number];

export type Finding = {
  check: CheckName;
  code: FindingCode;
  severity: Severity;
  /** The DNS name concerned, when there is one. */
  name?: string;
  /** A value to show or add (a suggested record, the include it lacks). */
  value?: string;
};

export type AuthenticationReport = {
  spf: CheckState;
  dkim: CheckState;
  dmarc: CheckState;
  findings: Finding[];
};

/** A DNS answer: the records, none (the name or type doesn't exist), or no answer. */
export type LookupResult = { ok: true; values: string[] } | { ok: false };

export interface DnsLookup {
  /** TXT records, each one's strings joined. */
  txt(name: string): Promise<LookupResult>;
  cname(name: string): Promise<LookupResult>;
}

/** A record the sending provider asks for, as stored with its setup. */
export type ExpectedRecord = { name: string; type: string; value: string };

export type AuthenticationInput = {
  domain: string;
  /** Null when the domain doesn't send. */
  sending: { provider: string; records: readonly ExpectedRecord[] } | null;
};

/** At most 10 SPF terms may cause lookups (RFC 7208 §4.6.4). */
export const SPF_LOOKUP_LIMIT = 10;
const SPF_NESTED_FETCH_LIMIT = 20;

/** "send", "@" or "send.example.com" → "send.example.com". */
export function absoluteName(name: string, domain: string): string {
  const cleaned = name.trim().toLowerCase().replace(/\.$/, "");
  const zone = domain.toLowerCase();
  if (!cleaned || cleaned === "@") return zone;
  return cleaned === zone || cleaned.endsWith(`.${zone}`) ? cleaned : `${cleaned}.${zone}`;
}

export function unquote(value: string) {
  return value.trim().replace(/^"|"$/g, "").replace(/"\s*"/g, "");
}

export function isSpf(value: string) {
  return /^v=spf1(\s|$)/i.test(unquote(value));
}

export function spfTerms(value: string) {
  return unquote(value).split(/\s+/).slice(1).filter(Boolean);
}

/** The mechanisms the provider's record relies on (its includes and addresses). */
export function requiredTerms(expected: string) {
  return spfTerms(expected)
    .map((term) => term.toLowerCase())
    .filter((term) => /^[+]?(include:|ip4:|ip6:|a:|mx:|exists:)/.test(term))
    .map((term) => term.replace(/^\+/, ""));
}

const LOOKUP_TERM = /^[+\-~?]?(include:|a\b|a:|a\/|mx\b|mx:|mx\/|ptr\b|ptr:|exists:)|^redirect=/i;

/** Counts the terms that cost a DNS lookup, following includes and redirects. */
async function spfLookupCount(record: string, dns: DnsLookup): Promise<number | null> {
  let count = 0;
  let fetches = 0;
  const visit = async (value: string, depth: number): Promise<boolean> => {
    for (const term of spfTerms(value)) {
      if (!LOOKUP_TERM.test(term)) continue;
      count += 1;
      if (count > SPF_LOOKUP_LIMIT) return true;
      const target = term.match(/^[+\-~?]?include:(.+)$/i)?.[1] ?? term.match(/^redirect=(.+)$/i)?.[1];
      if (!target || depth >= 10 || target.includes("%{")) continue;
      fetches += 1;
      if (fetches > SPF_NESTED_FETCH_LIMIT) return false;
      const answer = await dns.txt(target.toLowerCase());
      if (!answer.ok) return false;
      const nested = answer.values.filter(isSpf);
      if (nested.length === 1 && !(await visit(nested[0]!, depth + 1))) return false;
    }
    return true;
  };
  return (await visit(record, 0)) ? count : null;
}

function allTerm(record: string) {
  return spfTerms(record)
    .map((term) => term.toLowerCase())
    .find((term) => /^[+\-~?]?all$/.test(term));
}

function worst(findings: readonly Finding[], check: CheckName): CheckState {
  const of = findings.filter((finding) => finding.check === check).map((finding) => finding.severity);
  if (of.includes("problem")) return "PROBLEM";
  if (of.includes("unknown")) return "UNKNOWN";
  if (of.includes("attention")) return "ATTENTION";
  return "GOOD";
}

async function checkSpf(input: AuthenticationInput, dns: DnsLookup, findings: Finding[]) {
  const sending = input.sending;
  if (!sending) return { used: false, alignedHost: null as string | null };
  const expected = sending.records.filter((record) => record.type.toUpperCase() === "TXT" && isSpf(record.value));
  if (expected.length === 0) {
    // The provider sends with its own return address (Amazon SES without a
    // custom MAIL FROM): SPF passes for the provider's domain, and DMARC
    // relies on DKIM.
    findings.push({ check: "SPF", code: "SPF_PROVIDER_RETURN_PATH", severity: "info" });
    return { used: true, alignedHost: null };
  }
  let alignedHost: string | null = null;
  for (const record of expected) {
    const name = absoluteName(record.name, input.domain);
    const answer = await dns.txt(name);
    if (!answer.ok) {
      findings.push({ check: "SPF", code: "SPF_LOOKUP_FAILED", severity: "unknown", name });
      continue;
    }
    const found = answer.values.filter(isSpf);
    if (found.length === 0) {
      findings.push({ check: "SPF", code: "SPF_MISSING", severity: "problem", name, value: unquote(record.value) });
      continue;
    }
    if (found.length > 1) {
      findings.push({ check: "SPF", code: "SPF_MULTIPLE", severity: "problem", name });
      continue;
    }
    const actual = found[0]!;
    const terms = new Set(spfTerms(actual).map((term) => term.toLowerCase().replace(/^\+/, "")));
    const missing = requiredTerms(record.value).filter((term) => !terms.has(term));
    let healthy = true;
    if (missing.length > 0) {
      findings.push({ check: "SPF", code: "SPF_PROVIDER_NOT_INCLUDED", severity: "problem", name, value: missing.join(" ") });
      healthy = false;
    }
    const all = allTerm(actual);
    if (all === "+all" || all === "all") {
      findings.push({ check: "SPF", code: "SPF_ALLOWS_ANYONE", severity: "problem", name });
      healthy = false;
    } else if (!all && !/redirect=/i.test(actual)) {
      findings.push({ check: "SPF", code: "SPF_NO_ALL", severity: "attention", name });
    }
    const lookups = await spfLookupCount(actual, dns);
    if (lookups === null) {
      findings.push({ check: "SPF", code: "SPF_LOOKUP_FAILED", severity: "unknown", name });
      healthy = false;
    } else if (lookups > SPF_LOOKUP_LIMIT) {
      findings.push({ check: "SPF", code: "SPF_TOO_MANY_LOOKUPS", severity: "problem", name });
      healthy = false;
    }
    if (healthy) {
      findings.push({ check: "SPF", code: "SPF_OK", severity: "ok", name });
      alignedHost ??= name;
    }
  }
  return { used: true, alignedHost };
}

export function dkimKey(value: string) {
  const text = unquote(value).replace(/\s+/g, "");
  return text.match(/(?:^|;)p=([^;]*)/i)?.[1] ?? null;
}

export function hostName(value: string) {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

async function checkDkim(input: AuthenticationInput, dns: DnsLookup, findings: Finding[]) {
  const sending = input.sending;
  if (!sending) return false;
  const expected = sending.records.filter((record) => /(^|\.)_domainkey(\.|$)/i.test(record.name));
  if (expected.length === 0) {
    findings.push({ check: "DKIM", code: "DKIM_NOT_LISTED", severity: "unknown" });
    return false;
  }
  let good = true;
  for (const record of expected) {
    const name = absoluteName(record.name, input.domain);
    if (record.type.toUpperCase() === "CNAME") {
      const answer = await dns.cname(name);
      if (!answer.ok) {
        findings.push({ check: "DKIM", code: "DKIM_LOOKUP_FAILED", severity: "unknown", name });
        good = false;
        continue;
      }
      if (answer.values.length === 0) {
        findings.push({ check: "DKIM", code: "DKIM_MISSING", severity: "problem", name, value: record.value });
        good = false;
      } else if (!answer.values.some((value) => hostName(value) === hostName(record.value))) {
        findings.push({ check: "DKIM", code: "DKIM_DIFFERENT", severity: "problem", name, value: record.value });
        good = false;
      }
      continue;
    }
    const answer = await dns.txt(name);
    if (!answer.ok) {
      findings.push({ check: "DKIM", code: "DKIM_LOOKUP_FAILED", severity: "unknown", name });
      good = false;
      continue;
    }
    const keys = answer.values.map(dkimKey).filter((key) => key !== null);
    const wanted = dkimKey(record.value);
    if (keys.length === 0) {
      findings.push({ check: "DKIM", code: "DKIM_MISSING", severity: "problem", name, value: unquote(record.value) });
      good = false;
    } else if (wanted && !keys.includes(wanted)) {
      findings.push({ check: "DKIM", code: "DKIM_DIFFERENT", severity: "problem", name, value: unquote(record.value) });
      good = false;
    }
  }
  if (good) findings.push({ check: "DKIM", code: "DKIM_OK", severity: "ok" });
  return good;
}

/** For a domain that sends: receivers put mail that fails the checks in spam. */
export const SUGGESTED_DMARC = "v=DMARC1; p=quarantine";
/** For a domain that never sends: say so, and have receivers refuse fakes. */
export const SUGGESTED_DMARC_NO_SENDING = "v=DMARC1; p=reject";

function dmarcTags(record: string) {
  const tags = new Map<string, string>();
  for (const part of unquote(record).split(";")) {
    const [key, ...rest] = part.split("=");
    if (!key || rest.length === 0) continue;
    tags.set(key.trim().toLowerCase(), rest.join("=").trim());
  }
  return tags;
}

/** Relaxed alignment: the same organisational domain (a subdomain counts). */
function relaxedAligned(host: string, domain: string) {
  return host === domain || host.endsWith(`.${domain}`) || domain.endsWith(`.${host}`);
}

async function checkDmarc(
  input: AuthenticationInput,
  dns: DnsLookup,
  findings: Finding[],
  passes: { dkim: boolean; spfHost: string | null },
) {
  const name = `_dmarc.${input.domain.toLowerCase()}`;
  const sends = input.sending !== null;
  const answer = await dns.txt(name);
  if (!answer.ok) {
    findings.push({ check: "DMARC", code: "DMARC_LOOKUP_FAILED", severity: "unknown", name });
    return;
  }
  const records = answer.values.filter((value) => /^v=DMARC1\s*(;|$)/i.test(unquote(value)));
  let strictSpf = false;
  if (records.length === 0) {
    findings.push({
      check: "DMARC",
      code: "DMARC_MISSING",
      severity: sends ? "problem" : "attention",
      name,
      value: sends ? SUGGESTED_DMARC : SUGGESTED_DMARC_NO_SENDING,
    });
  } else if (records.length > 1) {
    findings.push({ check: "DMARC", code: "DMARC_MULTIPLE", severity: "problem", name });
  } else {
    const tags = dmarcTags(records[0]!);
    const policy = tags.get("p")?.toLowerCase();
    if (!policy || !["none", "quarantine", "reject"].includes(policy)) {
      findings.push({ check: "DMARC", code: "DMARC_INVALID", severity: "problem", name });
    } else {
      if (policy === "none") {
        findings.push({ check: "DMARC", code: "DMARC_MONITOR_ONLY", severity: "attention", name });
      }
      const pct = Number(tags.get("pct") ?? "100");
      if (policy !== "none" && Number.isFinite(pct) && pct < 100) {
        findings.push({ check: "DMARC", code: "DMARC_PARTIAL", severity: "attention", name, value: String(pct) });
      }
      if (!tags.get("rua")) {
        findings.push({ check: "DMARC", code: "DMARC_NO_REPORTS", severity: "info", name });
      }
      strictSpf = tags.get("aspf")?.toLowerCase() === "s";
      if (strictSpf && passes.spfHost && passes.spfHost !== input.domain.toLowerCase()) {
        findings.push({ check: "DMARC", code: "DMARC_STRICT_SPF", severity: "info", name, value: passes.spfHost });
      }
      if (!findings.some((finding) => finding.check === "DMARC" && finding.severity !== "info")) {
        findings.push({ check: "DMARC", code: "DMARC_OK", severity: "ok", name });
      }
    }
  }
  // Mail passes DMARC through an aligned DKIM signature or an aligned SPF
  // pass. Without either, receivers that check DMARC see it fail.
  if (sends) {
    const domain = input.domain.toLowerCase();
    const spfAligned =
      passes.spfHost !== null && (strictSpf ? passes.spfHost === domain : relaxedAligned(passes.spfHost, domain));
    const unknown = findings.some((finding) => finding.severity === "unknown" && finding.check !== "DMARC");
    if (!passes.dkim && !spfAligned && !unknown) {
      findings.push({ check: "DMARC", code: "DMARC_WOULD_FAIL", severity: "problem" });
    }
  }
}

export async function assessAuthentication(
  input: AuthenticationInput,
  dns: DnsLookup,
): Promise<AuthenticationReport> {
  const findings: Finding[] = [];
  const spf = await checkSpf(input, dns, findings);
  const dkim = await checkDkim(input, dns, findings);
  await checkDmarc(input, dns, findings, { dkim, spfHost: spf.alignedHost });
  return {
    spf: input.sending ? worst(findings, "SPF") : "NOT_USED",
    dkim: input.sending ? worst(findings, "DKIM") : "NOT_USED",
    dmarc: worst(findings, "DMARC"),
    findings,
  };
}
