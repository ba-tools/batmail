import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  configure: vi.fn(),
  preview: vi.fn(),
  requireSession: vi.fn(),
}));

vi.mock("@/platform/session", () => ({
  requireSession: mocks.requireSession,
}));

vi.mock("@/modules/domains/infrastructure/domain-control", () => {
  class DomainControlError extends Error {
    constructor(
      public readonly code: string,
      public readonly status: number,
    ) {
      super(code);
    }
  }
  return {
    configureCloudflareDnsControl: mocks.configure,
    previewCloudflareDnsControl: mocks.preview,
    DomainControlError,
  };
});

vi.mock("@/platform/telemetry/safe-logging", () => ({ logPrivateError: vi.fn() }));

import { GET, POST } from "@/app/api/domains/[id]/dns/cloudflare/route";

const domainId = "01984d40-67d0-7bd1-bb56-34c144237002";

describe("domain Cloudflare DNS route", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.requireSession.mockResolvedValue({ ctx: { actor: "owner" as const, source: "browser", correlationId: "corr-test", now: () => new Date() } });
  });

  it("allows an owner to preview without applying mutations", async () => {
    mocks.preview.mockResolvedValue({
      provider: "cloudflare",
      zoneName: "example.com",
      records: [],
    });
    const response = await GET(
      new NextRequest(
        `http://localhost/api/domains/${domainId}/dns/cloudflare`,
      ),
      { params: Promise.resolve({ id: domainId }) },
    );

    expect(response.status).toBe(200);
    expect(mocks.preview).toHaveBeenCalledTimes(1);
    expect(mocks.configure).not.toHaveBeenCalled();
  });

  it("requires explicit confirmation before applying DNS", async () => {
    const response = await POST(
      new NextRequest(
        `http://localhost/api/domains/${domainId}/dns/cloudflare`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: false }),
        },
      ),
      { params: Promise.resolve({ id: domainId }) },
    );

    expect(response.status).toBe(400);
    expect(mocks.configure).not.toHaveBeenCalled();
  });

  it("applies the confirmed plan through the domain command", async () => {
    mocks.configure.mockResolvedValue({ plan: { records: [] } });
    const response = await POST(
      new NextRequest(
        `http://localhost/api/domains/${domainId}/dns/cloudflare`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmed: true }),
        },
      ),
      { params: Promise.resolve({ id: domainId }) },
    );

    expect(response.status).toBe(200);
    expect(mocks.configure).toHaveBeenCalledTimes(1);
  });
});
