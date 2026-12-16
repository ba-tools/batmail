import { defineConfig, devices } from "@playwright/test";
import { E2E_ACCESS_KEY, E2E_BASE_URL, E2E_INSTALL_ID, E2E_PORT, e2eDatabaseUrl } from "./tests/e2e/support/environment";

// The real pages and the real sign-in, against a throwaway loopback database
// that the global setup recreates and migrates (E2E_DATABASE_URL). Each test
// mocks the mail JSON API in the browser.
export default defineConfig({
  testDir: "./tests/e2e",
  // Needs a production build and the real service worker: npm run test:pwa.
  // The README's pictures are drawn on request only: npm run screenshots.
  testIgnore: [
    "pwa-push.spec.ts",
    "pwa-device.spec.ts",
    ...(process.env.BATMAIL_SCREENSHOTS ? [] : ["screenshots.spec.ts"]),
  ],
  globalSetup: "./tests/e2e/support/global-setup.ts",
  fullyParallel: true,
  // The development server builds each page on its first visit.
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: E2E_BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    serviceWorkers: "block",
  },
  webServer: [
    {
      command: `npx next dev --hostname 127.0.0.1 --port ${E2E_PORT}`,
      url: `${E2E_BASE_URL}/sign-in`,
      reuseExistingServer: false,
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
      },
    },
  ],
  projects: [
    {
      name: "desktop-macos",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 960 },
      },
    },
    {
      name: "tablet-ipad",
      use: {
        ...devices["iPad Pro 11"],
        browserName: "chromium",
      },
    },
    {
      name: "phone-iphone",
      use: {
        ...devices["iPhone 13"],
        browserName: "chromium",
      },
    },
    {
      name: "phone-android",
      use: {
        ...devices["Pixel 7"],
        browserName: "chromium",
      },
    },
  ],
});
