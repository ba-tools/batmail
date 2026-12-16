import { describe, expect, it } from "vitest";
import { isSafeNextPath, safeNextPath } from "@/platform/session/domain/next-path";

describe("where a browser goes after signing in", () => {
  it("follows a path on this site, with its query and fragment", () => {
    for (const path of ["/", "/inbox?x=1", "/admin/domains", "/?folder=SENT&q=hello%20there", "/emails/abc#top"]) {
      expect(safeNextPath(path), path).toBe(path);
    }
  });

  it("goes home for anything that could leave the site", () => {
    const hostile = [
      "//evil.example",
      "/\\evil.example",
      "\\\\evil.example",
      "\\/evil.example",
      "/%5Cevil.example",
      "/%5cevil.example",
      "/%2F%2Fevil.example",
      "/%2Fevil.example",
      "https://evil.example",
      "http:evil.example",
      "javascript:alert(1)",
      "data:text/html,hi",
      "evil.example",
      " /inbox",
      "/\t/evil.example",
      "/\n/evil.example",
      "/\r\n/evil.example",
      "/%09/evil.example",
      "/%0a/evil.example",
      "/inbox\\..\\..\\evil",
      "/%E0%A4%A",
      "/" + "a".repeat(5000),
      "",
    ];
    for (const path of hostile) {
      expect(isSafeNextPath(path), JSON.stringify(path)).toBe(false);
      expect(safeNextPath(path), JSON.stringify(path)).toBe("/");
    }
  });

  it("goes home when there is no next path", () => {
    expect(safeNextPath(undefined)).toBe("/");
    expect(safeNextPath(null)).toBe("/");
  });
});
