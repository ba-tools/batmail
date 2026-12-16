import { systemContext } from "@/platform/context";
import { classifyError, logPrivateError } from "@/platform/telemetry/safe-logging";
import { endPushForEndedSessions } from "./infrastructure/push-devices";

/**
 * At web startup, after sessions made with an older access key were ended:
 * their devices stop getting notifications. Never stops the app from starting.
 */
export async function endSignedOutDevicesAtStartup() {
  try {
    await endPushForEndedSessions(systemContext("startup"));
  } catch (error) {
    logPrivateError("push_devices_startup_sweep_failed", classifyError(error));
  }
}
