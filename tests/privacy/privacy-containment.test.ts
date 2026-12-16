import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  scrubForPrivateLogging,
  scrubSentryEvent,
  scrubSensitiveString,
} from "@/platform/telemetry/telemetry-privacy";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import { purgePrivateBrowserStorage } from "@/lib/browser-storage";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { proxy } from "@/proxy";

describe("privacy containment", () => {
  it("removes mail, credentials, identity, request data, and span data", () => {
    const unsafe = {
      message:
        "arbitrary private provider detail",
      transaction: "/api/inbox/owner@example.com",
      user: { id: "user-a", email: "owner@example.com" },
      request: {
        method: "POST",
        url: "https://inbox.example/api/mail?token=plain-secret",
        headers: { authorization: "Bearer plain-secret" },
        data: { subject: "private subject", html: "<p>private</p>" },
      },
      extra: {
        subject: "private subject",
        apiKey: "re_abcdef123456",
        note: "contact owner@example.com",
      },
      exception: {
        values: [
          {
            type: "ProviderError",
            value: "unstructured private mail content",
          },
        ],
      },
      spans: [{ data: { "db.statement": "select private mail" } }],
    };

    const scrubbed = scrubSentryEvent(
      unsafe as unknown as Parameters<typeof scrubSentryEvent>[0],
    );
    const serialized = JSON.stringify(scrubbed);

    expect(scrubbed.user).toBeUndefined();
    expect(scrubbed.request).toEqual({
      method: "POST",
      url: "https://inbox.example/api/mail",
    });
    expect(scrubbed.spans?.[0]?.data).toBeUndefined();
    expect(serialized).not.toContain("owner@example.com");
    expect(serialized).not.toContain("arbitrary private provider detail");
    expect(serialized).not.toContain("unstructured private mail content");
    expect(serialized).not.toContain("re_abcdef123456");
    expect(serialized).not.toContain("private subject");
    expect(serialized).toContain("[REDACTED_EMAIL]");
  });

  it("redacts structured application logs before writing them", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    logPrivateError("provider_failed", {
      domainId: "domain-a",
      emailAddress: "owner@example.com",
      secret: "whsec_abcdef123456",
      note: "Bearer private-token",
    });

    const serialized = JSON.stringify(consoleError.mock.calls);
    expect(serialized).toContain("domain-a");
    expect(serialized).not.toContain("owner@example.com");
    expect(serialized).not.toContain("whsec_abcdef123456");
    expect(serialized).not.toContain("private-token");
    consoleError.mockRestore();
  });

  it("returns generic API failures and does not log exception messages", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const response = internalErrorResponse(
      "database_failed",
      new Error("owner@example.com private database detail"),
      { domainId: "domain-a" },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Internal server error",
    });
    const serialized = JSON.stringify(consoleError.mock.calls);
    expect(serialized).toContain("domain-a");
    expect(serialized).not.toContain("owner@example.com");
    expect(serialized).not.toContain("private database detail");
    consoleError.mockRestore();
  });

  it("strips query strings and common secret formats", () => {
    expect(
      scrubSensitiveString(
        "GET /api/mail?email=owner@example.com using eyJabc.def.ghi",
      ),
    ).toBe("GET /api/mail using [REDACTED]");
    expect(
      scrubForPrivateLogging({ body: "mail content", safeId: "resource-a" }),
    ).toEqual({ body: "[REDACTED]", safeId: "resource-a" });
  });

  it("purges caches, the offline database, notifications, badges, and workers", async () => {
    const deleteCache = vi.fn().mockResolvedValue(true);
    const closeNotification = vi.fn();
    const unregister = vi.fn().mockResolvedValue(true);
    const deleteDatabase = vi.fn(() => {
      const request = {} as IDBOpenDBRequest;
      queueMicrotask(() => request.onsuccess?.({} as Event));
      return request;
    });
    const clearAppBadge = vi.fn().mockResolvedValue(undefined);

    await purgePrivateBrowserStorage({
      caches: {
        keys: vi.fn().mockResolvedValue(["batmail-v1", "other-cache"]),
        delete: deleteCache,
      },
      indexedDB: { deleteDatabase },
      serviceWorker: {
        getRegistrations: vi.fn().mockResolvedValue([
          {
            getNotifications: vi
              .fn()
              .mockResolvedValue([{ close: closeNotification }]),
            unregister,
          },
        ]),
      } as never,
      clearAppBadge,
    });

    expect(deleteCache).toHaveBeenCalledTimes(2);
    expect(deleteDatabase).toHaveBeenCalledTimes(1);
    expect(closeNotification).toHaveBeenCalledOnce();
    expect(unregister).toHaveBeenCalledOnce();
    expect(clearAppBadge).toHaveBeenCalledOnce();
  });

  it("serves the service worker with a static-only cache allowlist", async () => {
    const worker = await readFile(
      path.join(process.cwd(), "public", "sw.js"),
      "utf8",
    );

    expect(worker).toContain('addEventListener("fetch"');
    expect(worker).toContain('url.pathname.startsWith("/_next/static/")');
    expect(worker).toContain('caches.match("/offline")');
    expect(worker).not.toContain('url.pathname.startsWith("/api/")');
    expect(worker).not.toContain("cache.put(request.clone()");
    expect(worker).not.toContain("caches.match(request).then(fetch");
  });

  it("marks public and authenticated application responses as non-cacheable", async () => {
    const response = await proxy(
      new NextRequest("http://localhost/api/health/live"),
    );

    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("cache-control")).toContain("private");
    expect(response.headers.get("pragma")).toBe("no-cache");
  });
});
