/**
 * Domain operation failures the server names by category.
 * Each maps to a plain-words message in the catalogue under
 * `admin.domains.errors`; anything else gets the general one.
 */
export const DOMAIN_ERROR_CODES = [
  "DOMAIN_ALREADY_EXISTS",
  "DOMAIN_PROVIDER_INVALID_CREDENTIAL",
  "DOMAIN_PROVIDER_PERMISSION_DENIED",
  "DOMAIN_PROVIDER_INVALID_DOMAIN",
  "DOMAIN_PROVIDER_LIMIT_REACHED",
  "DOMAIN_PROVIDER_REGISTERED_ELSEWHERE",
  "DOMAIN_PROVIDER_TEMPORARILY_UNAVAILABLE",
  "DOMAIN_PROVIDER_REJECTED",
  "DOMAIN_PROVIDER_REGION_CANNOT_RECEIVE",
  "DOMAIN_RECEIVING_IN_USE",
  "DOMAIN_DIRECTION_REQUIRED",
  "DOMAIN_CONNECTIONS_CONFLICT",
  "DOMAIN_CONNECTION_NOT_FOUND",
  "DOMAIN_CONNECTION_CANNOT_RECEIVE",
  "DOMAIN_CONNECTION_CANNOT_SEND",
  "DOMAIN_CONNECTION_CHANGED",
  "DOMAIN_SWITCH_UNFINISHED",
  "DOMAIN_SENDS_IN_FLIGHT",
  "DOMAIN_SWITCH_NOT_STARTED",
  "DOMAIN_SWITCH_CHANGED",
  "DOMAIN_SWITCH_BUSY",
  "DOMAIN_SAME_PROVIDER_OTHER_CONNECTION",
  "DOMAIN_CONNECTION_IN_USE",
  "DOMAIN_NOT_FOUND",
  "DOMAIN_ARCHIVE_EXISTS",
  "DOMAIN_CLEANUP_UNFINISHED",
  "DOMAIN_CLEANUP_BUSY",
  "DOMAIN_LIFECYCLE_PLAN_CHANGED",
  "DOMAIN_DELETE_CONFIRMATION",
  "DOMAIN_RESTORE_UNFINISHED",
  "DOMAIN_NAME_IN_USE",
  "DOMAIN_ADDRESS_IN_USE",
  "DOMAIN_NOT_VERIFIED",
  "DOMAIN_WEBHOOK_NOT_CONFIGURED",
  "WEBHOOK_BASE_URL_MISSING",
  "PROVIDER_UNSUPPORTED",
  "DNS_PROVIDER_NOT_CONFIGURED",
  "DNS_PROVIDER_INVALID_CREDENTIAL",
  "DNS_PROVIDER_PERMISSION_DENIED",
  "DNS_PROVIDER_ZONE_NOT_FOUND",
  "DNS_RECORD_CONFLICT",
  "DNS_PROVIDER_TEMPORARILY_UNAVAILABLE",
  "DNS_PROVIDER_REJECTED",
  "DNS_TOKEN_NAME_TAKEN",
  "DNS_TOKEN_NOT_FOUND",
] as const;

export type DomainErrorKey = (typeof DOMAIN_ERROR_CODES)[number] | "REFUSED" | "GENERIC";

const KNOWN = new Set<string>(DOMAIN_ERROR_CODES);

export function domainErrorKey(input: { code?: unknown; status?: number }): DomainErrorKey {
  if (typeof input.code === "string" && KNOWN.has(input.code)) {
    return input.code as DomainErrorKey;
  }
  if (input.status === 403) return "REFUSED";
  return "GENERIC";
}

/** What a DNS record is for, in one line. */
export function dnsRecordPurpose(record: { providerRecord: string; type: string; name: string }):
  | "dkim"
  | "spf"
  | "dmarc"
  | "receiveMx"
  | "bounceMx"
  | "other" {
  const label = record.providerRecord.toUpperCase();
  if (label.includes("DKIM")) return "dkim";
  if (label.includes("DMARC") || record.name.startsWith("_dmarc")) return "dmarc";
  if (label.includes("SPF") && record.type === "MX") return "bounceMx";
  if (label.includes("SPF")) return "spf";
  if (record.type === "MX") return "receiveMx";
  return "other";
}

/**
 * Found, missing or wrong. Batmail's own lookup wins when it finds a record
 * gone or changed, even one the provider verified earlier: a verified
 * domain is looked up again each hour for exactly that. Otherwise the
 * provider's word, or the lookup before the provider has looked.
 */
export function dnsRecordState({
  status,
  lookupStatus,
}: {
  status: string;
  lookupStatus?: string | null;
}): "found" | "missing" | "wrong" {
  if (lookupStatus === "WRONG") return "wrong";
  if (lookupStatus === "MISSING") return "missing";
  if (status !== "VERIFIED" && lookupStatus) {
    return lookupStatus === "FOUND" ? "found" : lookupStatus === "WRONG" ? "wrong" : "missing";
  }
  if (status === "VERIFIED") return "found";
  if (status === "FAILED" || status === "TEMPORARY_FAILURE") return "wrong";
  return "missing";
}
