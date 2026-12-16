/**
 * Whether a DNS record a provider asks for is there, judged from what DNS
 * answers, and when to look again. Pure: the lookups are in
 * `infrastructure/record-lookup`.
 */
import { absoluteName, dkimKey, hostName, isSpf, requiredTerms, spfTerms, unquote, type LookupResult } from "./auth-health";

export type RecordLookup = "FOUND" | "MISSING" | "WRONG";
export type RecordResult = { status: RecordLookup; value: string | null };
export type WantedRecord = { type: string; name: string; value: string };

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
export const FIRST_HOUR_CHECK_MS = 5 * MINUTE_MS;
export const LATER_CHECK_MS = HOUR_MS;
/** A new or corrected record can take up to this long to show everywhere. */
export const DNS_CHECK_LIMIT_MS = 72 * HOUR_MS;

const MAX_VALUE = 500;

/**
 * When to look again: every five minutes for an hour, every hour after that,
 * and no more after three days. `from` is when the owner started the check,
 * or when the provider was asked to confirm, whichever is later.
 */
export function nextDnsCheck(from: Date, now: Date): Date | null {
  const age = now.getTime() - from.getTime();
  const next = now.getTime() + (age < HOUR_MS ? FIRST_HOUR_CHECK_MS : LATER_CHECK_MS);
  return next - from.getTime() > DNS_CHECK_LIMIT_MS ? null : new Date(next);
}

/**
 * The full names a record may have. "@" is the mail domain itself; other
 * names are read against the DNS zone, as providers give them, and against
 * the mail domain when that is a subdomain of the zone.
 */
export function recordNames(name: string, domain: string, zone: string): string[] {
  const cleaned = name.trim();
  if (!cleaned || cleaned === "@") return [absoluteName("@", domain)];
  return [...new Set([absoluteName(cleaned, zone), absoluteName(cleaned, domain)])];
}

/** The values at the name that were meant to be this record, for comparing. */
function attempts(record: WantedRecord, values: readonly string[]) {
  if (record.type.toUpperCase() !== "TXT") return values;
  if (isSpf(record.value)) return values.filter(isSpf);
  if (dkimKey(record.value) !== null) return values.filter((value) => dkimKey(value) !== null);
  return [];
}

function matches(record: WantedRecord, value: string) {
  if (record.type.toUpperCase() !== "TXT") return hostName(value) === hostName(record.value);
  if (isSpf(record.value)) {
    // Other senders may share the record.
    const terms = new Set(spfTerms(value).map((term) => term.toLowerCase().replace(/^\+/, "")));
    return isSpf(value) && requiredTerms(record.value).every((term) => terms.has(term));
  }
  const key = dkimKey(record.value);
  return key === null ? unquote(value) === unquote(record.value) : dkimKey(value) === key;
}

export function judgeRecord(record: WantedRecord, values: readonly string[]): RecordResult {
  if (values.some((value) => matches(record, value))) return { status: "FOUND", value: null };
  const other = attempts(record, values)[0];
  return other === undefined
    ? { status: "MISSING", value: null }
    : { status: "WRONG", value: unquote(other).slice(0, MAX_VALUE) };
}

/**
 * One record's result from what the domain's own nameservers said at each
 * possible name, and what the system's resolver said. Either finding it is
 * enough; otherwise the nameservers' word counts. Null when nothing answered.
 */
export function judgeAnswers(
  record: WantedRecord,
  answers: ReadonlyArray<{ direct: LookupResult; system: LookupResult }>,
): RecordResult | null {
  const judged = answers.flatMap(({ direct, system }) => {
    const results = [direct, system].flatMap((answer) => (answer.ok ? [judgeRecord(record, answer.values)] : []));
    const found = results.find((result) => result.status === "FOUND");
    return found ? [found] : results.slice(0, 1);
  });
  return (
    judged.find((result) => result.status === "FOUND") ??
    judged.find((result) => result.status === "WRONG") ??
    judged[0] ??
    null
  );
}
