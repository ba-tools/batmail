import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  listDomainControl: vi.fn(),
}));

vi.mock("@/modules/domains/infrastructure/domain-control", () => ({
  listDomainControl: mocks.listDomainControl,
  isCloudflareDnsConfigured: vi.fn(() => false),
}));

vi.mock("@/platform/session", () => ({
  requireSession: vi.fn().mockResolvedValue({ ctx: { actor: "owner" as const, source: "browser", correlationId: "corr-test", now: () => new Date() } }),
}));

import { GET as getDomains } from "@/app/api/domains/route";

describe("secret list contracts", () => {
  beforeEach(() => {
    mocks.listDomainControl.mockResolvedValue([
      {
        id: "domain-a",
        name: "example.com",
        provider: "resend",
        providerDomainId: "provider-domain-a",
        verification: { status: "VERIFIED", checkedAt: null },
        capabilities: { sending: true, receiving: true },
        region: "us-east-1",
        credential: {
          stored: true,
          verifiedAt: null,
          rotatedAt: null,
          versions: [],
        },
        webhook: {
          configured: true,
          status: "ENABLED",
          endpoint: "https://hooks.example.com/api/webhooks/resend/domain-a",
          events: ["email.received"],
          checkedAt: null,
          lastValidAt: null,
          secretStored: true,
        },
        dnsRecords: [],
        createdAt: new Date("2026-07-27T00:00:00.000Z"),
        updatedAt: new Date("2026-07-27T00:00:00.000Z"),
      },
    ]);
  });

  it("returns domain secret presence without masked or plaintext values", async () => {
    const response = await getDomains(new NextRequest("http://localhost/api/domains"));
    const body = await response.json();

    expect(body.data[0]).toMatchObject({
      credential: { stored: true },
      webhook: { secretStored: true },
      verification: { status: "VERIFIED" },
    });
    expect(body.data[0]).not.toHaveProperty("providerApiKey");
  });
});
