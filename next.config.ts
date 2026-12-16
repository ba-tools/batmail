import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

// A development server can be reached through a tunnel. Turbopack's
// development chunk names are stable even when their contents change, while
// a CDN treats `/_next/static` as immutable. Give every dev process a fresh
// asset namespace so a restart cannot mix old and new chunks.
const devAssetRevision = process.env.BATMAIL_DEV_ASSET_REVISION?.replace(/[^a-zA-Z0-9_-]/g, "");
const devAssetPrefix =
  process.env.NODE_ENV === "development" && devAssetRevision ? `/dev-assets-${devAssetRevision}` : undefined;
// Hosts other than localhost that may load the development server (a LAN
// address or a tunnel hostname). Comma-separated; unused in production.
const devAllowedOrigins = (process.env.DEV_ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  // `next dev` must not write its own rules file into the repository.
  agentRules: false,
  // The floating dev badge covers bottom-corner controls (Send, the phone
  // Compose button) in development and in e2e runs.
  devIndicators: false,
  // The image runs `next start` from a self-contained build.
  experimental: {
    // Composer uploads pass through the proxy: 30 MB per request. The
    // default is 10 MB.
    proxyClientMaxBodySize: "30mb",
  },
  // The image build skips Next's own type check: it is the slowest step
  // inside Docker, and CI runs `npm run typecheck` on the same sources.
  typescript: {
    ignoreBuildErrors: process.env.BATMAIL_IMAGE_BUILD === "1",
  },
  assetPrefix: devAssetPrefix,
  allowedDevOrigins: devAllowedOrigins,
  poweredByHeader: false,
  async headers() {
    return [
      {
        // A private mailbox: never in a search index.
        source: "/:path*",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },
};

export default withSentryConfig(withNextIntl(nextConfig), {
  silent: true,
  // No source maps leave the machine unless a Sentry project is configured.
  sourcemaps: { disable: !process.env.SENTRY_AUTH_TOKEN },
  telemetry: false,
  webpack: {
    treeshake: {
      removeDebugLogging: true,
    },
  },
});
