import type { NextRequest } from "next/server";
import { CSRF_COOKIE, CSRF_HEADER } from "./cookies";
import { PEER_HEADER, resolveClientAddress, trustedProxyCount } from "./domain/client-address";
import { guardRequest } from "./domain/request-guard";

// Request checks with no database access, shared by the proxy and the
// route helper.

/** Cookies are Secure whenever the app is served over https. */
export function cookiesAreSecure(request?: NextRequest): boolean {
  const appUrl = process.env.APP_URL?.trim();
  if (appUrl) return appUrl.startsWith("https://");
  if (!request) return false;
  return (
    request.nextUrl.protocol === "https:" ||
    request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https"
  );
}

/** The origins a state-changing request may come from. */
export function allowedOrigins(request: NextRequest): string[] {
  const origins = new Set<string>();
  const appUrl = process.env.APP_URL?.trim();
  if (appUrl) {
    try {
      origins.add(new URL(appUrl).origin.toLowerCase());
    } catch {
      // A malformed APP_URL is refused at startup.
    }
  }
  const host = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || request.headers.get("host");
  if (host) {
    const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
    const protocol = forwarded || request.nextUrl.protocol.replace(/:$/, "");
    origins.add(`${protocol}://${host}`.toLowerCase());
  }
  return [...origins];
}

/** The address a sign-in attempt came from, for the rate limit (TRUSTED_PROXIES). */
export function clientAddress(request: NextRequest): string {
  return resolveClientAddress({
    peer: request.headers.get(PEER_HEADER),
    forwardedFor: request.headers.get("x-forwarded-for"),
    trustedProxies: trustedProxyCount(process.env.TRUSTED_PROXIES),
  });
}

export function guardStateChange(request: NextRequest) {
  return guardRequest({
    method: request.method,
    pathname: request.nextUrl.pathname,
    origin: request.headers.get("origin"),
    secFetchSite: request.headers.get("sec-fetch-site"),
    allowedOrigins: allowedOrigins(request),
    csrfCookie: request.cookies.get(CSRF_COOKIE)?.value ?? null,
    csrfHeader: request.headers.get(CSRF_HEADER),
  });
}

