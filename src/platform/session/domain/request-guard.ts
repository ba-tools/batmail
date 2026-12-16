import { tokensMatch } from "./session-token";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export type RequestGuardInput = {
  method: string;
  pathname: string;
  /** The Origin header, if any. */
  origin: string | null;
  /** The Sec-Fetch-Site header, if any. */
  secFetchSite: string | null;
  /** Origins this app is served from: APP_URL's and the request's own. */
  allowedOrigins: readonly string[];
  csrfCookie: string | null;
  csrfHeader: string | null;
};

export type RequestGuardResult = { allowed: true } | { allowed: false; reason: "cross-site" | "csrf" };

/** Provider notifications are signed and come from outside: exempt. */
export function isWebhookPath(pathname: string): boolean {
  return pathname.startsWith("/api/webhooks/");
}

/**
 * Every state-changing request must come from the app's own origin (by
 * Origin or Sec-Fetch-Site) and echo the CSRF cookie in the X-CSRF-Token
 * header. Reads pass; webhooks are exempt.
 */
export function guardRequest(input: RequestGuardInput): RequestGuardResult {
  if (SAFE_METHODS.has(input.method.toUpperCase())) return { allowed: true };
  if (isWebhookPath(input.pathname)) return { allowed: true };

  const site = input.secFetchSite?.toLowerCase() ?? null;
  if (site && site !== "same-origin") return { allowed: false, reason: "cross-site" };
  if (input.origin !== null) {
    if (!input.allowedOrigins.includes(input.origin.toLowerCase())) {
      return { allowed: false, reason: "cross-site" };
    }
  } else if (!site) {
    return { allowed: false, reason: "cross-site" };
  }

  if (!input.csrfCookie || !input.csrfHeader || !tokensMatch(input.csrfCookie, input.csrfHeader)) {
    return { allowed: false, reason: "csrf" };
  }
  return { allowed: true };
}
