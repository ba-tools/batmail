import * as Sentry from "@sentry/nextjs";
import { sentryPrivacyOptions } from "@/platform/telemetry/telemetry-privacy";

const dsn = process.env.SENTRY_DSN;
if (dsn) {
  Sentry.init({
    dsn,
    tracesSampleRate: 0.1,
    enabled: process.env.NODE_ENV === "production",
    ...sentryPrivacyOptions,
  });
}
