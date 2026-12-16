import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseEnvFile } from "../../scripts/lib/env-file";

const read = (path: string) => readFileSync(resolve(path), "utf8");

describe("the install documentation", () => {
  it("describes every setting in .env.example", () => {
    const configuration = read("docs/configuration.md");
    const settings = [...parseEnvFile(read(".env.example")).keys(), "VAULT_MASTER_KEY_FILE"];
    for (const name of settings) expect(configuration, name).toContain(`\`${name}\``);
  });

  it("links pages that exist, and the Settings sections link those pages", () => {
    const pages = readdirSync(resolve("docs")).filter((page) => page.endsWith(".md"));
    for (const page of pages) {
      for (const [, target] of read(`docs/${page}`).matchAll(/\]\(([a-z-]+\.md)(?:#[a-z-]+)?\)/g)) {
        expect(pages, `${page} → ${target}`).toContain(target);
      }
    }
    for (const component of ["backups-section", "updates-section"]) {
      for (const [, target] of read(`src/components/settings/${component}.tsx`).matchAll(/docsUrl\("([^"]+)"\)/g)) {
        expect(pages, `${component} → ${target}`).toContain(target);
      }
    }
  });

  it("routes only the two signed webhook paths, as the proxy examples do", () => {
    expect(readdirSync(resolve("src/app/api/webhooks")).sort()).toEqual(["cloudflare", "resend"]);
    for (const provider of ["cloudflare", "resend"]) {
      expect(readdirSync(resolve(`src/app/api/webhooks/${provider}`))).toEqual(["[domainId]"]);
    }
    const caddy = read("docs/public-address.md");
    expect(caddy).toContain("path_regexp ^/api/webhooks/(resend|cloudflare)/[0-9a-fA-F-]{36}$");
    expect(caddy).toContain("respond 404");
  });

  it("gives example values only", () => {
    for (const page of readdirSync(resolve("docs")).filter((page) => page.endsWith(".md"))) {
      const text = read(`docs/${page}`);
      for (const [host] of text.matchAll(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|dev|app|co)\b/g)) {
        expect(
          /(^|\.)example\.(com|net|org)$|^(github\.com|ghcr\.io|r2\.cloudflarestorage\.com)$|cloudflarestorage\.com$/.test(host),
          `${page}: ${host}`,
        ).toBe(true);
      }
    }
  });
});
