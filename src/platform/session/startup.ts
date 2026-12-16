import { getWebEnvironment } from "@/platform/config/web-environment";
import { classifyError, logPrivateError } from "@/platform/telemetry/safe-logging";
import { sessionService } from "./server";

/**
 * At web startup: refuse to run without a usable ACCESS_KEY, then end every
 * session made with an earlier key, so changing the key signs everyone out.
 */
export async function prepareSessions() {
  getWebEnvironment();
  try {
    const ended = await sessionService().endSessionsOfOldKeys();
    if (ended > 0) console.log(`sessions_ended_for_changed_key=${ended}`);
  } catch (error) {
    // The database may not be up yet; each request checks the key anyway.
    logPrivateError("session_startup_failed", classifyError(error));
  }
}
