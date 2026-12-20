import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
      "@demo": path.resolve(__dirname, "demo"),
    },
  },
  test: {
    clearMocks: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Database-backed suites run inside the guarded migration validation.
    exclude: ["tests/**/*.db.test.ts", "**/node_modules/**"],
  },
});
