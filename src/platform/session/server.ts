import { cookies, headers } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { getWebEnvironment } from "@/platform/config/web-environment";
import { ownerContext, type RequestContext } from "@/platform/context";
import { requestCorrelationId } from "@/platform/correlation/correlation";
import { SessionService, type SessionRecord } from "./application/session-service";
import { CSRF_COOKIE, SESSION_COOKIE, SESSION_COOKIE_MAX_AGE } from "./cookies";
import { guardStateChange } from "./request-checks";
import { refuseCrossSiteRequest } from "./refused-attempts";
import { PrismaSessionStore } from "./infrastructure/prisma-session-store";

const globalForSessions = globalThis as unknown as { batmailSessions?: SessionService };

/** One session service per web process (its sign-in rate limit lives here). */
export function sessionService(): SessionService {
  globalForSessions.batmailSessions ??= new SessionService({
    store: new PrismaSessionStore(),
    accessKey: () => getWebEnvironment().accessKey,
  });
  return globalForSessions.batmailSessions;
}

export type SessionAuth =
  | { ctx: RequestContext; session: SessionRecord; response?: never }
  | { ctx?: never; session?: never; response: NextResponse };

function unauthorized() {
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

/**
 * The route helper: the signed-in owner's context, or the response to send.
 * State-changing requests must also pass the cross-site checks.
 */
export async function requireSession(request: NextRequest): Promise<SessionAuth> {
  const guard = guardStateChange(request);
  if (!guard.allowed) return { response: await refuseCrossSiteRequest(request, guard) };
  const session = await sessionService().resolve(request.cookies.get(SESSION_COOKIE)?.value);
  if (!session) return { response: unauthorized() };
  return { ctx: ownerContext(requestCorrelationId(request)), session };
}

/** For server components: the signed-in session, or null. */
export async function getPageSession(): Promise<SessionRecord | null> {
  const jar = await cookies();
  return sessionService().resolve(jar.get(SESSION_COOKIE)?.value);
}

/** For server components that act: a context for the signed-in owner. */
export async function pageContext(): Promise<RequestContext | null> {
  const session = await getPageSession();
  if (!session) return null;
  const supplied = (await headers()).get("x-correlation-id");
  return ownerContext(supplied && /^[0-9a-f-]{36}$/i.test(supplied) ? supplied.toLowerCase() : crypto.randomUUID());
}

export function setSessionCookies(
  response: NextResponse,
  input: { token: string; csrfToken: string; secure: boolean },
) {
  response.cookies.set(SESSION_COOKIE, input.token, {
    httpOnly: true,
    secure: input.secure,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_COOKIE_MAX_AGE,
  });
  response.cookies.set(CSRF_COOKIE, input.csrfToken, {
    httpOnly: false,
    secure: input.secure,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_COOKIE_MAX_AGE,
  });
}

export function clearSessionCookie(response: NextResponse, secure: boolean) {
  response.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
}
