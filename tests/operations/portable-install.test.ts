import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

function filesUnder(path: string): string[] {
  const absolute = resolve(root, path);
  if (!existsSync(absolute)) return [];
  if (statSync(absolute).isFile()) return [path];
  return readdirSync(absolute).flatMap((entry) =>
    entry === "generated" ? [] : filesUnder(relative(root, join(absolute, entry))),
  );
}

// Everything that ships or runs: application code, scripts, config, CI.
const shippedFiles = [
  ...filesUnder("src"),
  ...filesUnder("scripts"),
  ...filesUnder("config"),
  ...filesUnder("public"),
  ...filesUnder(".github"),
  ...filesUnder("docker"),
  "compose.yaml",
  "next.config.ts",
  "playwright.config.ts",
  "playwright.pwa.config.ts",
  "prisma.config.ts",
  "package.json",
  ".env.example",
  "prisma/schema.prisma",
].filter((path) => /\.(tsx?|mjs|js|json|sh|ya?ml|css|env|example|prisma|webmanifest)$/.test(path));

describe("a portable install", () => {
  it("ties nothing to one machine", () => {
    for (const path of shippedFiles) {
      expect(read(path), path).not.toMatch(
        /\/Users\/|\/opt\/homebrew|keychain|security (add|find)-generic-password|clamdscan/i,
      );
    }
  });

  it("reads hostnames, the vault key and the scanner only from settings", () => {
    const environment = read("src/platform/config/environment.ts");
    for (const setting of ["APP_URL", "WEBHOOK_BASE_URL", "CLAMAV_HOST", "CLAMAV_PORT"]) {
      expect(environment).toContain(setting);
    }
    expect(read("src/platform/config/vault-environment.ts")).toContain("VAULT_MASTER_KEY_FILE");
    expect(read("next.config.ts")).toContain("DEV_ALLOWED_ORIGINS");

    const example = read(".env.example");
    for (const setting of [
      "APP_URL",
      "WEBHOOK_BASE_URL",
      "ACCESS_KEY",
      "INSTALL_ID",
      "VAULT_MASTER_KEY",
      "CLAMAV_HOST",
      "CLAMAV_PORT",
      "DEV_ALLOWED_ORIGINS",
    ]) {
      expect(example).toMatch(new RegExp(`^#? ?${setting}=`, "m"));
    }
  });
});
