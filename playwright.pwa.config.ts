import { defineConfig, devices } from "@playwright/test";
import { webpush } from "./src/platform/push/web-push";
import { E2E_ACCESS_KEY, E2E_BASE_URL, E2E_INSTALL_ID, E2E_PORT, e2eDatabaseUrl } from "./tests/e2e/support/environment";

// Push is set up on this server, with a throwaway key pair for the run.
const vapid = webpush.generateVAPIDKeys();

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: ["pwa-shell.spec.ts", "pwa-push.spec.ts", "pwa-device.spec.ts"],
  globalSetup: "./tests/e2e/support/global-setup.ts",
  fullyParallel: false,
  // One browser at a time: the specs share one server and its database, and
  // one asserts on the devices that database holds.
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: E2E_BASE_URL,
    serviceWorkers: "allow",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: `npx next start --hostname 127.0.0.1 --port ${E2E_PORT}`,
    url: `${E2E_BASE_URL}/offline`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      DATABASE_URL: e2eDatabaseUrl(),
      ACCESS_KEY: E2E_ACCESS_KEY,
      INSTALL_ID: E2E_INSTALL_ID,
      APP_URL: E2E_BASE_URL,
      // Never reached: the tests mock the mail API.
      S3_ENDPOINT: "http://127.0.0.1:9",
      S3_ACCESS_KEY_ID: "e2e",
      S3_SECRET_ACCESS_KEY: "e2e-storage-secret",
      VAULT_MASTER_KEY: `1:${Buffer.alloc(32, 7).toString("base64")}`,
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      VAPID_SUBJECT: E2E_BASE_URL.replace("http://", "https://"),
    },
  },
  projects: [
    {
      name: "desktop-macos",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 960 },
      },
    },
  ],
});
