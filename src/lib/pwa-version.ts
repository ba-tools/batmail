import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APP_VERSION } from "@/platform/config/version";

let cached: string | null = null;

/**
 * The version the service worker is registered under (/sw.js?v=...): this
 * build's ID, so every new build installs a new worker that waits for
 * "Update ready · Reload". Falls back to the app version (development).
 */
export function serviceWorkerVersion(): string {
  if (cached) return cached;
  let version = APP_VERSION;
  try {
    const buildId = readFileSync(join(process.cwd(), ".next", "BUILD_ID"), "utf8").trim();
    if (/^[A-Za-z0-9._-]{1,64}$/.test(buildId)) version = buildId;
  } catch {
    // No production build here.
  }
  cached = version;
  return version;
}
