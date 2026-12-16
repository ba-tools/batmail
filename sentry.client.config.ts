import * as Sentry from "@sentry/nextjs";
import { sentryPrivacyOptions } from "@/platform/telemetry/telemetry-privacy";
import { PUBLIC_CONFIG_META } from "@/platform/config/public-config";

// The DSN reaches the page at request time (root layout), never the bundle.
const dsn =
  typeof document === "undefined"
    ? undefined
    : document
        .querySelector(`meta[name="${PUBLIC_CONFIG_META.sentryDsn}"]`)
        ?.getAttribute("content") || undefined;
if (dsn) {
  Sentry.init({
    dsn,
    tracesSampleRate: 0.1,
    enabled: process.env.NODE_ENV === "production",
    ...sentryPrivacyOptions,
  });
}
