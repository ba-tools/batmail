import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { deviceLabelFrom } from "@/platform/session/domain/session-policy";
import {
  clearSessionCookie,
  clientAddress,
  cookiesAreSecure,
  guardStateChange,
  recordRefusedAttempt,
  refuseCrossSiteRequest,
  requireSession,
  sessionService,
  setSessionCookies,
  SESSION_COOKIE,
} from "@/platform/session";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { recordAuditEvent } from "@/platform/audit";
import { ownerContext } from "@/platform/context";
import { requestCorrelationId } from "@/platform/correlation/correlation";
import { classifyError, logPrivateError } from "@/platform/telemetry/safe-logging";
import { endPushForEndedSessions } from "@/modules/notifications";

const signInSchema = z.object({ accessKey: z.string().min(1).max(1024) }).strict();

// GET /api/session — this browser's session and the other signed-in browsers.
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const sessions = await sessionService().listSessions();
  return NextResponse.json({
    data: sessions.map((session) => ({
      id: session.id,
      deviceLabel: session.deviceLabel,
      createdAt: session.createdAt.toISOString(),
      lastSeenAt: session.lastSeenAt.toISOString(),
      current: session.id === auth.session.id,
    })),
  });
}

// POST /api/session — sign in with the access key.
export async function POST(request: NextRequest) {
  const guard = guardStateChange(request);
  if (!guard.allowed) return refuseCrossSiteRequest(request, guard);
  const parsed = signInSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request", code: "VALIDATION_ERROR" }, { status: 422 });
  }
  try {
    const client = clientAddress(request);
    const result = await sessionService().signIn({
      accessKey: parsed.data.accessKey,
      client,
      deviceLabel: deviceLabelFrom(request.headers.get("user-agent")),
    });
    if (!result.ok) {
      await recordRefusedAttempt({ kind: result.reason, client, correlationId: requestCorrelationId(request) });
      if (result.reason === "rate-limited") {
        return NextResponse.json(
          { error: "Too many attempts", code: "RATE_LIMITED" },
          { status: 429, headers: { "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)) } },
        );
      }
      return NextResponse.json({ error: "Wrong access key", code: "WRONG_KEY" }, { status: 401 });
    }
    await recordAuditEvent(ownerContext(requestCorrelationId(request)), {
      action: "session.sign_in",
      targetType: "session",
      targetId: result.session.id,
      recovery: { reversible: true },
    });
    const response = new NextResponse(null, { status: 204 });
    setSessionCookies(response, {
      token: result.token,
      csrfToken: result.csrfToken,
      secure: cookiesAreSecure(request),
    });
    return response;
  } catch (error) {
    return internalErrorResponse("Sign-in failed", error, {});
  }
}

// DELETE /api/session — sign this browser out.
export async function DELETE(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  await sessionService().signOut(request.cookies.get(SESSION_COOKIE)?.value);
  await recordAuditEvent(auth.ctx, {
    action: "session.sign_out",
    targetType: "session",
    targetId: auth.session.id,
    recovery: { reversible: false },
  });
  // This browser's notifications end with its session, even if its own
  // "forget this device" step didn't reach the server.
  await endPushForEndedSessions(auth.ctx).catch((error: unknown) =>
    logPrivateError("push_devices_session_sweep_failed", classifyError(error)),
  );
  const response = new NextResponse(null, { status: 204 });
  clearSessionCookie(response, cookiesAreSecure(request));
  return response;
}
