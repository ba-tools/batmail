// Public values the page carries at request time, so the same build serves
// any install (nothing install-specific is inlined into the bundle).
export const PUBLIC_CONFIG_META = {
  sentryDsn: "batmail-sentry-dsn",
  version: "batmail-version",
} as const;
