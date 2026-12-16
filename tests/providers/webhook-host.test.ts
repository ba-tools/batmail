import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decideWebhookHost,
  isSignedWebhookPath,
  webhookOnlyHostname,
} from "@/platform/http/webhook-host";
import { proxy } from "@/proxy";

const DOMAIN_ID = "6f1c2a52-9d4e-4f0a-8b1c-3d2e1f0a9b8c";
const APP = "https://mail.example.com";
const HOOKS = "https://hooks.example.net";

function request(url: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  return new NextRequest(url, { method: init.method ?? "GET", headers: init.headers });
}

describe("the webhook hostname", () => {
  const saved = { APP_URL: process.env.APP_URL, WEBHOOK_BASE_URL: process.env.WEBHOOK_BASE_URL };

  beforeEach(() => {
    process.env.APP_URL = APP;
    process.env.WEBHOOK_BASE_URL = HOOKS;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("knows only the exact signed notification paths", () => {
    expect(isSignedWebhookPath(`/api/webhooks/resend/${DOMAIN_ID}`)).toBe(true);
    expect(isSignedWebhookPath(`/api/webhooks/cloudflare/${DOMAIN_ID}`)).toBe(true);
    expect(isSignedWebhookPath(`/api/webhooks/resend/${DOMAIN_ID}/`)).toBe(false);
    expect(isSignedWebhookPath(`/api/webhooks/resend/${DOMAIN_ID}/extra`)).toBe(false);
    expect(isSignedWebhookPath("/api/webhooks/resend/not-an-id")).toBe(false);
    expect(isSignedWebhookPath(`/api/webhooks/ses/${DOMAIN_ID}`)).toBe(false);
    expect(isSignedWebhookPath("/api/webhooks/")).toBe(false);
    expect(isSignedWebhookPath(`/x/api/webhooks/resend/${DOMAIN_ID}`)).toBe(false);
  });

  it("is a hostname of its own, or none", () => {
    expect(webhookOnlyHostname({ APP_URL: APP, WEBHOOK_BASE_URL: HOOKS })).toBe("hooks.example.net");
    expect(webhookOnlyHostname({ APP_URL: APP })).toBeNull();
    expect(webhookOnlyHostname({ APP_URL: APP, WEBHOOK_BASE_URL: "" })).toBeNull();
    expect(webhookOnlyHostname({ APP_URL: APP, WEBHOOK_BASE_URL: "https://mail.example.com/hooks" })).toBeNull();
    expect(webhookOnlyHostname({ WEBHOOK_BASE_URL: "https://HOOKS.example.net:8443" })).toBe("hooks.example.net");
  });

  it("names the request's host by Host or a forwarded host, ignoring the port", () => {
    const base = { webhookHostname: "hooks.example.net", method: "POST", pathname: "/" };
    expect(decideWebhookHost({ ...base, host: "hooks.example.net:443", forwardedHost: null })).toBe("refuse");
    expect(decideWebhookHost({ ...base, host: "127.0.0.1:3000", forwardedHost: "hooks.example.net" })).toBe("refuse");
    expect(decideWebhookHost({ ...base, host: "mail.example.com", forwardedHost: null })).toBe("not-webhook-host");
    expect(decideWebhookHost({ ...base, webhookHostname: null, host: "hooks.example.net", forwardedHost: null })).toBe(
      "not-webhook-host",
    );
  });

  it("passes a POST to a signed path on the webhook hostname, without a session or CSRF token", async () => {
    for (const provider of ["resend", "cloudflare"]) {
      const response = await proxy(
        request(`${HOOKS}/api/webhooks/${provider}/${DOMAIN_ID}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
        }),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("x-middleware-next")).toBe("1");
      expect(response.headers.get("set-cookie")).toBeNull();
    }
  });

  it("refuses everything else on the webhook hostname: pages, other API, other methods, framework files", async () => {
    const refused = [
      request(`${HOOKS}/`),
      request(`${HOOKS}/sign-in`),
      request(`${HOOKS}/admin/providers`),
      request(`${HOOKS}/api/health/live`),
      request(`${HOOKS}/api/session`, { method: "POST" }),
      request(`${HOOKS}/api/providers`),
      request(`${HOOKS}/api/events`),
      request(`${HOOKS}/robots.txt`),
      request(`${HOOKS}/offline`),
      request(`${HOOKS}/sw.js`),
      request(`${HOOKS}/favicon.ico`),
      request(`${HOOKS}/manifest.webmanifest`),
      request(`${HOOKS}/_next/static/chunks/app.js`),
      request(`${HOOKS}/dev-assets-abc/_next/static/chunks/app.js`),
      request(`${HOOKS}/api/webhooks/resend/${DOMAIN_ID}`),
      request(`${HOOKS}/api/webhooks/resend/${DOMAIN_ID}`, { method: "PUT" }),
      request(`${HOOKS}/api/webhooks/resend/${DOMAIN_ID}/x`, { method: "POST" }),
      request(`${HOOKS}/api/webhooks/resend/nope`, { method: "POST" }),
      request(`${HOOKS}/api/webhooks/ses/${DOMAIN_ID}`, { method: "POST" }),
      // Reached through a proxy that keeps the original host only in X-Forwarded-Host.
      request("http://127.0.0.1:3000/admin", { headers: { "x-forwarded-host": "hooks.example.net" } }),
    ];
    for (const each of refused) {
      const response = await proxy(each);
      expect(response.status, `${each.method} ${each.url}`).toBe(404);
      expect(response.headers.get("x-middleware-next")).toBeNull();
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("set-cookie")).toBeNull();
      await expect(response.json()).resolves.toEqual({ error: "Not found" });
    }
  });

  it("leaves the app's own hostname as it was", async () => {
    const page = await proxy(request(`${APP}/sign-in`));
    expect(page.status).toBe(200);
    const asset = await proxy(request(`${APP}/_next/static/chunks/app.js`));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("x-robots-tag")).toBeNull();
    const signedOut = await proxy(request(`${APP}/admin/providers`));
    expect(signedOut.status).toBe(307);
    const webhook = await proxy(
      request(`${APP}/api/webhooks/resend/${DOMAIN_ID}`, { method: "POST" }),
    );
    expect(webhook.status).toBe(200);
    // Only the exact signed paths are public on the app's hostname too.
    const other = await proxy(request(`${APP}/api/webhooks/resend/${DOMAIN_ID}/x`, { method: "POST" }));
    expect(other.status).toBe(401);
  });

  it("serves everything on one hostname when no webhook address is set", async () => {
    delete process.env.WEBHOOK_BASE_URL;
    const page = await proxy(request(`${HOOKS}/sign-in`));
    expect(page.status).toBe(200);
  });
});
