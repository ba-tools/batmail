import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  s3Send: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    $queryRaw: mocks.queryRaw,
  },
}));

vi.mock("@/platform/storage/s3", () => ({
  s3: {
    send: mocks.s3Send,
  },
}));

import { GET as getLiveness } from "@/app/api/health/live/route";
import { GET as getReadiness } from "@/app/api/health/ready/route";
import { proxy } from "@/proxy";

describe("health boundaries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns a dependency-free sanitized liveness response", async () => {
    const response = await getLiveness();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: "ok" });
    expect(mocks.queryRaw).not.toHaveBeenCalled();
    expect(mocks.s3Send).not.toHaveBeenCalled();
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("keeps readiness private at the application boundary", async () => {
    const response = await proxy(
      new NextRequest("http://localhost/api/health/ready"),
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" });
  });

  it("serves only versioned Next.js assets without an application session", async () => {
    const staticResponse = await proxy(
      new NextRequest(
        "http://localhost/dev-assets-ui-realignment-v3/_next/static/chunks/app.js",
      ),
    );
    const imageResponse = await proxy(
      new NextRequest(
        "http://localhost/dev-assets-ui-realignment-v3/_next/image/example.png",
      ),
    );

    expect(staticResponse.status).toBe(200);
    expect(imageResponse.status).toBe(200);
    expect(staticResponse.headers.get("location")).toBeNull();

    const prefixedPrivateResponse = await proxy(
      new NextRequest("http://localhost/dev-assets-ui-realignment-v3/accounts"),
    );

    expect(prefixedPrivateResponse.status).toBe(307);
    expect(prefixedPrivateResponse.headers.get("location")).toContain(
      "/sign-in?next=",
    );
  });

  it("sends a signed-out visit to sign-in, and keeps every page out of search indexes", async () => {
    const home = await proxy(new NextRequest("http://localhost/"));
    expect(home.status).toBe(307);
    expect(new URL(home.headers.get("location")!).pathname).toBe("/sign-in");
    expect(home.headers.get("location")).not.toContain("next=");

    const signIn = await proxy(new NextRequest("http://localhost/sign-in"));
    expect(signIn.status).toBe(200);
    expect(signIn.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const robots = await proxy(new NextRequest("http://localhost/robots.txt"));
    expect(robots.status).toBe(200);
  });

  it("reports only bounded dependency states when readiness fails", async () => {
    mocks.queryRaw.mockRejectedValue(
      new Error("postgresql://private-user:private-password@database"),
    );
    mocks.s3Send.mockRejectedValue(
      new Error("http://minio.internal:9000 secret-access-key"),
    );

    const response = await getReadiness();
    const body = await response.json();
    const serialized = JSON.stringify(body);

    expect(response.status).toBe(503);
    expect(body).toEqual({
      status: "not_ready",
      checks: {
        database: "error",
        objectStorage: "error",
      },
    });
    expect(serialized).not.toContain("private-password");
    expect(serialized).not.toContain("minio.internal");
    expect(serialized).not.toContain("secret-access-key");
  });

  it("reports readiness only when every private dependency responds", async () => {
    mocks.queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    mocks.s3Send.mockResolvedValue({ Buckets: [] });

    const response = await getReadiness();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "ready",
      checks: {
        database: "ok",
        objectStorage: "ok",
      },
    });
  });
});
