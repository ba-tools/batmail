import { NextRequest, NextResponse } from "next/server";
import { requireSession, sessionService } from "@/platform/session";
import { recordAuditEvent } from "@/platform/audit";
import { classifyError, logPrivateError } from "@/platform/telemetry/safe-logging";
import { endPushForEndedSessions } from "@/modules/notifications";

// DELETE /api/session/others — sign out every other browser.
export async function DELETE(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const ended = await sessionService().signOutOthers(auth.session.id);
  await recordAuditEvent(auth.ctx, {
    action: "session.sign_out_others",
    targetType: "session",
    targetId: auth.session.id,
    safeMetadata: { affectedCount: ended },
    recovery: { reversible: false },
  });
  // The other browsers stop getting notifications too.
  await endPushForEndedSessions(auth.ctx).catch((error: unknown) =>
    logPrivateError("push_devices_session_sweep_failed", classifyError(error)),
  );
  return NextResponse.json({ data: { ended } });
}
