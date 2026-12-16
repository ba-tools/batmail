import {
  AUTH_RESULTS,
  type AuthenticationVerdict,
  type AuthResult,
} from "@/platform/email-providers/capabilities";

export type RecordedAuthentication = AuthenticationVerdict & {
  source: "provider" | "header" | null;
};

const NOT_KNOWN: RecordedAuthentication = {
  spf: null,
  dkim: null,
  dmarc: null,
  source: null,
};

function stripComments(value: string) {
  // RFC 8601 allows (comments), possibly nested; drop them before reading.
  let result = "";
  let depth = 0;
  for (const character of value) {
    if (character === "(") depth += 1;
    else if (character === ")" && depth > 0) depth -= 1;
    else if (depth === 0) result += character;
  }
  return result;
}

function asResult(value: string | undefined): AuthResult | null {
  const lower = value?.toLowerCase();
  return lower && (AUTH_RESULTS as readonly string[]).includes(lower)
    ? (lower as AuthResult)
    : null;
}

/**
 * Reads one Authentication-Results header (RFC 8601): its authserv-id and
 * the first spf, dkim and dmarc result. Returns null when it can't be read.
 */
export function parseAuthenticationResults(header: string): {
  authservId: string;
  verdict: AuthenticationVerdict;
} | null {
  const clauses = stripComments(header)
    .split(";")
    .map((clause) => clause.trim())
    .filter(Boolean);
  const authservId = clauses.shift()?.split(/\s+/)[0]?.toLowerCase();
  if (!authservId) return null;
  const verdict: AuthenticationVerdict = { spf: null, dkim: null, dmarc: null };
  for (const clause of clauses) {
    const match = clause.match(/^(spf|dkim|dmarc)\s*=\s*([a-z]+)/i);
    if (!match) continue;
    const method = match[1].toLowerCase() as keyof AuthenticationVerdict;
    if (verdict[method] === null) verdict[method] = asResult(match[2]);
  }
  return { authservId, verdict };
}

/**
 * The SPF, DKIM and DMARC results to record for a received email: the
 * provider's own verdict when it gives one, otherwise the topmost
 * Authentication-Results header when, and only when, one of the provider's
 * receiving servers wrote it. Anything lower down could have been written
 * by the sender, so it is never trusted.
 */
export function recordedAuthentication(input: {
  providerVerdict: AuthenticationVerdict | null;
  authenticationResults: readonly string[];
  trustedAuthServIds: readonly string[];
}): RecordedAuthentication {
  const verdict = input.providerVerdict;
  if (verdict && (verdict.spf || verdict.dkim || verdict.dmarc)) {
    return { ...verdict, source: "provider" };
  }
  const topmost = input.authenticationResults[0];
  if (!topmost) return NOT_KNOWN;
  const parsed = parseAuthenticationResults(topmost);
  const trusted = new Set(input.trustedAuthServIds.map((id) => id.toLowerCase()));
  if (!parsed || !trusted.has(parsed.authservId)) return NOT_KNOWN;
  const { spf, dkim, dmarc } = parsed.verdict;
  if (!spf && !dkim && !dmarc) return NOT_KNOWN;
  return { spf, dkim, dmarc, source: "header" };
}
