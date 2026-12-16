import { parsePublicEnvironment } from "@/platform/config/environment";
import { PUBLIC_CONFIG_META } from "@/platform/config/public-config";

let cached:
  | ReturnType<typeof parsePublicEnvironment>
  | undefined;

function readMeta(name: string): string | undefined {
  const value = document
    .querySelector(`meta[name="${name}"]`)
    ?.getAttribute("content");
  return value || undefined;
}

// In the browser the values come from the page (the root layout writes them
// at request time); on the server straight from the environment. Nothing is
// inlined at build time.
export function getPublicEnvironment() {
  if (cached) return cached;
  cached =
    typeof document === "undefined"
      ? parsePublicEnvironment({
          NODE_ENV: process.env.NODE_ENV,
          SENTRY_DSN: process.env.SENTRY_DSN,
        })
      : parsePublicEnvironment({
          NODE_ENV: process.env.NODE_ENV,
          SENTRY_DSN: readMeta(PUBLIC_CONFIG_META.sentryDsn),
        });
  return cached;
}
