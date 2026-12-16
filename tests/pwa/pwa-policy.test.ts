import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { pwaManifest } from "@/lib/pwa-manifest";

const worker = readFileSync(resolve("public/sw.js"), "utf8");
const proxy = readFileSync(resolve("src/proxy.ts"), "utf8");

describe("PWA privacy policy", () => {
  it("allowlists only the offline shell and immutable static assets", () => {
    expect(worker).toContain('"/offline"');
    expect(worker).toContain('url.pathname.startsWith("/_next/static/")');
    expect(worker).toContain('matchAll(/(?:src|href)="');
    expect(worker).toContain("request.mode === \"navigate\"");
    expect(worker).not.toMatch(/cache\.put\([^)]*api/i);
    expect(worker).not.toMatch(/STATIC_SHELL[\s\S]*\/api\//);
    expect(worker).not.toContain("Authorization");
    expect(worker).not.toContain("cookie");
  });

  it("keeps every public and authenticated API response private and no-store", () => {
    expect(proxy).toContain(
      '"private, no-store, no-cache, max-age=0, must-revalidate"',
    );
    expect(proxy).toContain('pathname.startsWith("/api/")');
    expect(proxy).toContain('pathname === "/offline"');
  });

  it("publishes install metadata, maskable icons, and mailbox shortcuts", () => {
    expect(pwaManifest.display).toBe("standalone");
    expect(pwaManifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ purpose: "maskable" }),
      ]),
    );
    expect(pwaManifest).toMatchObject({ id: "/", name: "Batmail", short_name: "Batmail", start_url: "/", scope: "/" });
    expect(pwaManifest.shortcuts?.map((shortcut) => shortcut.url)).toEqual([
      "/",
      "/compose",
      "/?focus=search",
    ]);
  });

  it("is installable everywhere: 192 and 512 icons for any shape and maskable, and an Apple icon", () => {
    for (const purpose of ["any", "maskable"]) {
      const sizes = pwaManifest.icons.filter((icon) => icon.purpose === purpose).map((icon) => icon.sizes);
      expect(sizes, purpose).toEqual(["192x192", "512x512"]);
    }
    const files = [...pwaManifest.icons.map((icon) => icon.src), "/apple-touch-icon.png"];
    for (const file of files) {
      const png = readFileSync(resolve(`public${file}`));
      // A PNG of the size the manifest says.
      expect(png.subarray(1, 4).toString("latin1"), file).toBe("PNG");
      const size = pwaManifest.icons.find((icon) => icon.src === file)?.sizes ?? "180x180";
      expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, file).toBe(size);
    }
    expect(readFileSync(resolve("src/app/layout.tsx"), "utf8")).toContain('href="/apple-touch-icon.png"');
  });

  it("serves the manifest, icons and service worker to a signed-out browser", async () => {
    const { proxy: runProxy } = await import("@/proxy");
    const saved = { APP_URL: process.env.APP_URL, WEBHOOK_BASE_URL: process.env.WEBHOOK_BASE_URL };
    process.env.APP_URL = "https://mail.example.com";
    process.env.WEBHOOK_BASE_URL = "https://hooks.example.com";
    try {
      for (const path of [
        "/manifest.webmanifest",
        "/sw.js",
        ...pwaManifest.icons.map((icon) => icon.src),
        "/apple-touch-icon.png",
      ]) {
        // Passed straight through, never redirected to sign-in.
        const response = await runProxy(new NextRequest(`https://mail.example.com${path}`));
        expect(response.headers.get("x-middleware-next"), path).toBe("1");
        expect(response.headers.get("location"), path).toBeNull();
      }
      const page = await runProxy(new NextRequest("https://mail.example.com/admin/settings"));
      expect(page.headers.get("x-middleware-next")).toBeNull();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
