import * as Sentry from "@sentry/nextjs";
import { sentryPrivacyOptions } from "@/platform/telemetry/telemetry-privacy";

let enabled = false;

export function initializeWorkerTelemetry(input: {
  dsn?: string;
  production: boolean;
}) {
  if (!input.dsn) return;
  Sentry.init({
    dsn: input.dsn,
    enabled: input.production,
    tracesSampleRate: 0.1,
    ...sentryPrivacyOptions,
  });
  enabled = input.production;
}

export function captureWorkerException(error: unknown) {
  if (enabled) Sentry.captureException(error);
}

export async function flushWorkerTelemetry() {
  if (enabled) await Sentry.flush(2_000);
}
