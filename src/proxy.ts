import { NextRequest, NextResponse } from "next/server";
import { CSRF_COOKIE, SESSION_COOKIE, SESSION_COOKIE_MAX_AGE } from "@/platform/session/cookies";
import { isSafeNextPath } from "@/platform/session/domain/next-path";
import { newCsrfToken } from "@/platform/session/domain/session-token";
import { cookiesAreSecure, guardStateChange } from "@/platform/session/request-checks";
import { refuseCrossSiteRequest } from "@/platform/session/refused-attempts";
import { decideWebhookHost, isSignedWebhookPath, webhookOnlyHostname } from "@/platform/http/webhook-host";

// Reachable without a session. Every API route still checks the session
// itself; the proxy only saves signed-out browsers a round trip.
function isPublicPath(pathname: string): boolean {
  if (pathname === "/sign-in") return true;
  if (pathname === "/offline") return true;
  if (pathname === "/robots.txt") return true;
  if (pathname === "/api/health/live") return true;
  if (pathname === "/api/session") return true;
  // Signed provider notifications only.
  if (isSignedWebhookPath(pathname)) return true;
  return false;
}

// Framework files and icons the app serves as they are, without a session.
function isStaticAsset(pathname: string): boolean {
  return /^\/(?:_next\/static|_next\/image)(?:\/|$)/.test(pathname)
    || ["/favicon.ico", "/manifest.webmanifest", "/sw.js", "/icon-192.png", "/icon-512.png", "/icon-maskable-192.png", "/icon-maskable-512.png", "/apple-touch-icon.png"].includes(pathname);
}

function isVersionedNextAsset(pathname: string): boolean {
  return /^\/dev-assets-[a-zA-Z0-9_-]+\/_next\/(?:static|image)(?:\/|$)/.test(
    pathname,
  );
}

function finish(request: NextRequest, response: NextResponse): NextResponse {
  response.headers.set(
    "Cache-Control",
    "private, no-store, no-cache, max-age=0, must-revalidate",
  );
  response.headers.set("Pragma", "no-cache");
  response.headers.set("Expires", "0");
  response.headers.set("X-Robots-Tag", "noindex, nofollow");
  const secure = cookiesAreSecure(request);
  if (!request.cookies.get(CSRF_COOKIE)?.value && !response.cookies.get(CSRF_COOKIE)) {
    response.cookies.set(CSRF_COOKIE, newCsrfToken(), {
      httpOnly: false,
      secure,
      sameSite: "lax",
      path: "/",
      maxAge: SESSION_COOKIE_MAX_AGE,
    });
  }
  // Keep the browser's cookie as long as the server keeps sliding the session.
  const session = request.cookies.get(SESSION_COOKIE)?.value;
  if (session && request.method === "GET" && request.headers.get("sec-fetch-dest") === "document") {
    response.cookies.set(SESSION_COOKIE, session, {
      httpOnly: true,
      secure,
      sameSite: "lax",
      path: "/",
      maxAge: SESSION_COOKIE_MAX_AGE,
    });
  }
  return response;
}

export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;

  // The public webhook hostname answers only signed provider notifications.
  const webhookHost = decideWebhookHost({
    webhookHostname: webhookOnlyHostname({ APP_URL: process.env.APP_URL, WEBHOOK_BASE_URL: process.env.WEBHOOK_BASE_URL }),
    method: request.method,
    pathname,
    host: request.headers.get("host") ?? request.nextUrl.host,
    forwardedHost: request.headers.get("x-forwarded-host"),
  });
  if (webhookHost === "refuse") {
    const refused = NextResponse.json({ error: "Not found" }, { status: 404 });
    refused.headers.set("Cache-Control", "no-store");
    refused.headers.set("X-Robots-Tag", "noindex, nofollow");
    return refused;
  }
  if (webhookHost === "allow") {
    const passed = NextResponse.next();
    passed.headers.set("Cache-Control", "no-store");
    passed.headers.set("X-Robots-Tag", "noindex, nofollow");
    return passed;
  }

  if (isStaticAsset(pathname)) {
    return NextResponse.next();
  }

  // A development server behind a tunnel gives each revision a unique asset
  // prefix; let only those static subtrees through untouched.
  if (isVersionedNextAsset(pathname)) {
    return NextResponse.next();
  }

  // The sign-in page's old address, from bookmarks and older installs.
  if (pathname === "/login" || pathname === "/login/") {
    const signIn = new URL("/sign-in", request.url);
    signIn.search = "";
    const next = request.nextUrl.searchParams.get("next");
    if (next && next !== "/" && isSafeNextPath(next)) signIn.searchParams.set("next", next);
    return finish(request, NextResponse.redirect(signIn, 308));
  }

  // Cross-site protection for every state-changing request (webhooks exempt).
  const guard = guardStateChange(request);
  if (!guard.allowed) {
    return finish(request, await refuseCrossSiteRequest(request, guard));
  }

  if (isPublicPath(pathname)) {
    return finish(request, NextResponse.next());
  }

  // The session itself is checked by the page or route; no cookie means
  // signed out for certain.
  if (!request.cookies.get(SESSION_COOKIE)?.value) {
    if (pathname.startsWith("/api/")) {
      return finish(request, NextResponse.json({ error: "Unauthorized" }, { status: 401 }));
    }
    const signIn = new URL("/sign-in", request.url);
    const next = pathname + request.nextUrl.search;
    if (next !== "/" && isSafeNextPath(next)) signIn.searchParams.set("next", next);
    return finish(request, NextResponse.redirect(signIn));
  }

  return finish(request, NextResponse.next());
}

// Every path, so the webhook hostname can refuse framework files too; the
// app's own static files pass straight through above.
export const config = {
  matcher: ["/:path*"],
};
