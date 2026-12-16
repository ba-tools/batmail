import * as Sentry from "@sentry/nextjs";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./sentry.server.config");
    if (process.env.NEXT_PHASE !== "phase-production-build") {
      const { prepareSessions } = await import("@/platform/session/startup");
      await prepareSessions();
      // Sessions a new access key just ended take their notifications along.
      const { endSignedOutDevicesAtStartup } = await import("@/modules/notifications/startup");
      await endSignedOutDevicesAtStartup();
    }
  }
  if (process.env.NEXT_RUNTIME === "edge") {
    await import("./sentry.edge.config");
  }
}

export const onRequestError = Sentry.captureRequestError;
