import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, sessionService } from "@/platform/session";
import { recordAuditEvent } from "@/platform/audit";
import { classifyError, logPrivateError } from "@/platform/telemetry/safe-logging";
import { endPushForEndedSessions } from "@/modules/notifications";

// DELETE /api/session/:id — sign out one other browser.
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const id = (await params).id;
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: "SESSION_NOT_FOUND" }, { status: 404 });
  }
  // This browser signs out with DELETE /api/session.
  if (id === auth.session.id) {
    return NextResponse.json({ error: "CURRENT_SESSION" }, { status: 409 });
  }
  if (!(await sessionService().signOutSession(id))) {
    return NextResponse.json({ error: "SESSION_NOT_FOUND" }, { status: 404 });
  }
  await recordAuditEvent(auth.ctx, {
    action: "session.revoke",
    targetType: "session",
    targetId: id,
    recovery: { reversible: false },
  });
  // That browser stops getting notifications too.
  await endPushForEndedSessions(auth.ctx).catch((error: unknown) =>
    logPrivateError("push_devices_session_sweep_failed", classifyError(error)),
  );
  return new NextResponse(null, { status: 204 });
}
