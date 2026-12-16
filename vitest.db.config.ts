import path from "node:path";
import { defineConfig } from "vitest/config";

// Tests that run the real mail pipeline against a throwaway loopback
// Postgres. Started only by the guarded migration validation
// (`npm run db:validate:migrations`), which creates and migrates that
// database and passes its URL; never pointed at a real install.
//
// Suites that time something run in a pass of their own, after the rest
// (BATMAIL_DB_TIMING_SUITES=1), so other work never skews the timings.
const TIMING_SUITES = ["tests/search/search-performance.db.test.ts"];
const timingPass = process.env.BATMAIL_DB_TIMING_SUITES === "1";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  test: {
    clearMocks: true,
    environment: "node",
    include: timingPass ? TIMING_SUITES : ["tests/**/*.db.test.ts"],
    exclude: timingPass ? ["**/node_modules/**"] : [...TIMING_SUITES, "**/node_modules/**"],
    fileParallelism: false,
    setupFiles: ["tests/support/db-reset.ts", "tests/support/db-worker-login.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
