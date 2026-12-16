import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  createDomainControl: vi.fn(),
  isCloudflareDnsConfigured: vi.fn(),
  logPrivateError: vi.fn(),
  requireSession: vi.fn(),
}));

vi.mock("@/platform/session", () => ({
  requireSession: mocks.requireSession,
}));

vi.mock("@/platform/telemetry/safe-logging", () => ({
  logPrivateError: mocks.logPrivateError,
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
    createDomainControl: mocks.createDomainControl,
    isCloudflareDnsConfigured: mocks.isCloudflareDnsConfigured,
    listDomainControl: vi.fn(),
    DomainControlError,
  };
});

import { POST } from "@/app/api/domains/route";
import { DomainControlError } from "@/modules/domains/infrastructure/domain-control";

describe("domain creation route errors", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.requireSession.mockResolvedValue({ ctx: { actor: "owner" as const, source: "browser", correlationId: "corr-test", now: () => new Date() } });
  });

  it("returns and logs only the safe provider category", async () => {
    mocks.createDomainControl.mockRejectedValue(
      new DomainControlError("DOMAIN_PROVIDER_PERMISSION_DENIED", 403),
    );
    const response = await POST(
      new NextRequest("http://localhost/api/domains", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-correlation-id": "01984d40-67d0-7bd1-bb56-34c144230010",
        },
        body: JSON.stringify({
          domain: "mail.example.com",
          receiving: { provider: "resend" },
          sending: { provider: "resend" },
        }),
      }),
    );

    expect(response.status).toBe(403);
    expect(mocks.createDomainControl).toHaveBeenCalledWith(
      expect.objectContaining({ actor: "owner" }),
      {
        name: "mail.example.com",
        receiving: { provider: "resend" },
        sending: { provider: "resend" },
      },
    );
    await expect(response.json()).resolves.toEqual({
      error: "Domain operation failed",
      code: "DOMAIN_PROVIDER_PERMISSION_DENIED",
    });
    expect(response.headers.get("x-correlation-id")).toBe(
      "01984d40-67d0-7bd1-bb56-34c144230010",
    );
    expect(mocks.logPrivateError).toHaveBeenCalledWith(
      "domain_control_create_rejected",
      {
        correlationId: "01984d40-67d0-7bd1-bb56-34c144230010",
        errorCode: "DOMAIN_PROVIDER_PERMISSION_DENIED",
        httpStatus: 403,
      },
    );
    expect(JSON.stringify(mocks.logPrivateError.mock.calls)).not.toContain(
      "mail.example.com",
    );
  });

  it("no longer takes a provider key with a domain", async () => {
    const response = await POST(
      new NextRequest("http://localhost/api/domains", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          domain: "mail.example.com",
          receiving: { provider: "resend" },
          sending: null,
          providerApiKey: "provider-secret",
        }),
      }),
    );

    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).not.toContain(
      "provider-secret",
    );
    expect(mocks.createDomainControl).not.toHaveBeenCalled();
  });

  it("needs at least one direction", async () => {
    const response = await POST(
      new NextRequest("http://localhost/api/domains", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          domain: "mail.example.com",
          receiving: null,
          sending: null,
        }),
      }),
    );

    expect(response.status).toBe(400);
    expect(mocks.createDomainControl).not.toHaveBeenCalled();
  });
});
