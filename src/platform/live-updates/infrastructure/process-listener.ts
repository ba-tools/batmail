import { getDatabaseEnvironment } from "@/platform/config/database-environment";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import { LiveListener } from "./listener";

const globalForLive = globalThis as unknown as { batmailLiveListener?: LiveListener };

/** This web process's one LISTEN connection, made on first use. */
export function liveListener(): LiveListener {
  globalForLive.batmailLiveListener ??= new LiveListener({
    connectionString: getDatabaseEnvironment().databaseUrl,
    log: (event, detail) => logPrivateError(event, detail ?? {}),
  });
  return globalForLive.batmailLiveListener;
}
