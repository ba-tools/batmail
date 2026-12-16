import { describe, expect, it, vi } from "vitest";
import type { Resend } from "resend";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import {
  providerFailure,
  ResendDomainProvider,
  STEP_ONE_WEBHOOK_EVENTS,
} from "@/platform/email-providers/resend/resend-domain-provider";

function providerWith(mocks: {
  create?: ReturnType<typeof vi.fn>;
  list?: ReturnType<typeof vi.fn>;
  get?: ReturnType<typeof vi.fn>;
  update?: ReturnType<typeof vi.fn>;
  verify?: ReturnType<typeof vi.fn>;
  remove?: ReturnType<typeof vi.fn>;
  webhookCreate?: ReturnType<typeof vi.fn>;
  webhookList?: ReturnType<typeof vi.fn>;
  webhookGet?: ReturnType<typeof vi.fn>;
  webhookUpdate?: ReturnType<typeof vi.fn>;
}) {
  return new ResendDomainProvider({
    domains: {
      create: mocks.create ?? vi.fn(),
      list: mocks.list ?? vi.fn(),
      get: mocks.get ?? vi.fn(),
      update: mocks.update ?? vi.fn(),
      verify: mocks.verify ?? vi.fn(),
      remove: mocks.remove ?? vi.fn(),
    },
    webhooks: {
      create: mocks.webhookCreate ?? vi.fn(),
      list: mocks.webhookList ?? vi.fn(),
      get: mocks.webhookGet ?? vi.fn(),
      update: mocks.webhookUpdate ?? vi.fn(),
    },
  } as unknown as Resend);
}

describe("Resend domain adapter", () => {
  it("normalizes provider DNS, verification, and capability state", async () => {
    const create = vi.fn().mockResolvedValue({
      data: {
        id: "provider-domain-a",
        name: "Example.COM",
        status: "partially_verified",
        created_at: "2026-07-27T00:00:00Z",
        region: "us-east-1",
        capabilities: { sending: "enabled", receiving: "disabled" },
        records: [
          {
            record: "DKIM",
            name: "resend._domainkey",
            type: "TXT",
            value: "public-dns-value",
            ttl: "Auto",
            status: "pending",
          },
          {
            record: "Receiving",
            name: "",
            type: "MX",
            value: "inbound-smtp.us-east-1.amazonaws.com",
            ttl: "Auto",
            priority: 10,
            status: "verified",
          },
        ],
      },
      error: null,
    });
    const provider = providerWith({ create });

    const snapshot = await provider.createDomain("example.com", {
      sendingEnabled: true,
      receivingEnabled: false,
    });

    // Only the capabilities the domain uses this provider for are asked for.
    expect(create).toHaveBeenCalledWith({
      name: "example.com",
      capabilities: { sending: "enabled", receiving: "disabled" },
    });

    expect(snapshot).toEqual({
      provider: "resend",
      id: "provider-domain-a",
      name: "example.com",
      region: "us-east-1",
      verificationStatus: "PARTIALLY_VERIFIED",
      sendingEnabled: true,
      receivingEnabled: false,
      records: [
        {
          record: "DKIM",
          name: "resend._domainkey",
          type: "TXT",
          value: "public-dns-value",
          ttl: "Auto",
          priority: null,
          status: "PENDING",
        },
        {
          record: "Receiving",
          name: "@",
          type: "MX",
          value: "inbound-smtp.us-east-1.amazonaws.com",
          ttl: "Auto",
          priority: 10,
          status: "VERIFIED",
        },
      ],
    });
  });

  it("uses a stable idempotency header for domain creation", async () => {
    const create = vi.fn().mockResolvedValue({
      data: {
        id: "provider-domain-a",
        name: "example.com",
        status: "pending",
        created_at: "2026-08-02T00:00:00Z",
        region: "us-east-1",
        capabilities: { sending: "enabled", receiving: "enabled" },
        records: [],
      },
      error: null,
    });
    const provider = providerWith({ create });

    await provider.createDomain("example.com", {
      idempotencyKey: "batmail-domain-stable",
      sendingEnabled: true,
      receivingEnabled: true,
    });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ name: "example.com" }),
      { headers: { "Idempotency-Key": "batmail-domain-stable" } },
    );
  });

  it("enables sending and receiving on an adopted provider domain", async () => {
    const update = vi.fn().mockResolvedValue({
      data: { id: "provider-domain-a", object: "domain" },
      error: null,
    });
    const get = vi.fn().mockResolvedValue({
      data: {
        id: "provider-domain-a",
        name: "example.com",
        status: "pending",
        created_at: "2026-08-02T00:00:00Z",
        region: "us-east-1",
        capabilities: { sending: "enabled", receiving: "enabled" },
        records: [],
      },
      error: null,
    });
    const provider = providerWith({ update, get });

    await expect(
      provider.configureDomainCapabilities("provider-domain-a", {
        sendingEnabled: true,
        receivingEnabled: true,
      }),
    ).resolves.toMatchObject({
      sendingEnabled: true,
      receivingEnabled: true,
    });
    expect(update).toHaveBeenCalledWith({
      id: "provider-domain-a",
      capabilities: { sending: "enabled", receiving: "enabled" },
    });
    expect(get).toHaveBeenCalledWith("provider-domain-a");
  });

  it("reconciles a provider domain by exact normalized name", async () => {
    const list = vi.fn().mockResolvedValue({
      data: {
        data: [
          { id: "provider-domain-a", name: "Example.COM" },
          { id: "provider-domain-b", name: "not-example.com" },
        ],
        has_more: false,
      },
      error: null,
    });
    const get = vi.fn().mockResolvedValue({
      data: {
        id: "provider-domain-a",
        name: "example.com",
        status: "verified",
        created_at: "2026-08-02T00:00:00Z",
        region: "us-east-1",
        capabilities: { sending: "enabled", receiving: "enabled" },
        records: [],
      },
      error: null,
    });
    const provider = providerWith({ list, get });

    await expect(
      provider.findDomainByName("example.com"),
    ).resolves.toMatchObject({ id: "provider-domain-a", name: "example.com" });
    expect(list).toHaveBeenCalledWith({ limit: 100 });
    expect(get).toHaveBeenCalledWith("provider-domain-a");
  });

  it("returns a new signing secret only from webhook creation", async () => {
    const webhookCreate = vi.fn().mockResolvedValue({
      data: {
        id: "webhook-a",
        object: "webhook",
        signing_secret: "whsec_secret",
      },
      error: null,
    });
    const provider = providerWith({ webhookCreate });

    const webhook = await provider.configureWebhook({
      providerDomainId: "provider-domain-a",
      endpoint: "https://hooks.example.com/api/webhooks/resend/domain-a",
      events: ["email.received"],
    });

    expect(webhook).toMatchObject({
      id: "webhook-a",
      status: "ENABLED",
      signingSecret: "whsec_secret",
    });
    expect(webhookCreate).toHaveBeenCalledWith({
      endpoint: "https://hooks.example.com/api/webhooks/resend/domain-a",
      events: ["email.received"],
    });
  });

  it("subscribes to received mail and every delivery event by default", async () => {
    const webhookCreate = vi.fn().mockResolvedValue({
      data: { id: "webhook-a", object: "webhook", signing_secret: "whsec_secret" },
      error: null,
    });
    const provider = providerWith({ webhookCreate });

    await provider.configureWebhook({
      providerDomainId: "provider-domain-a",
      endpoint: "https://hooks.example.com/api/webhooks/resend/domain-a",
    });

    expect(webhookCreate).toHaveBeenCalledWith({
      endpoint: "https://hooks.example.com/api/webhooks/resend/domain-a",
      events: [...STEP_ONE_WEBHOOK_EVENTS],
    });
  });

  it("fails closed for unregistered webhook authority", async () => {
    const provider = providerWith({});
    await expect(
      provider.configureWebhook({
        providerDomainId: "provider-domain-a",
        endpoint: "https://hooks.example.com",
        events: ["contact.deleted"],
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<MailProviderError>>({
        code: "RESEND_WEBHOOK_EVENT_UNSUPPORTED",
        retryable: false,
      }),
    );
  });

  it.each([
    ["invalid_api_key", 403, "INVALID_CREDENTIAL", false],
    ["restricted_api_key", 401, "INSUFFICIENT_PERMISSION", false],
    ["invalid_access", 403, "INSUFFICIENT_PERMISSION", false],
    ["validation_error", 422, "INVALID_INPUT", false],
    ["rate_limit_exceeded", 429, "TEMPORARY", true],
    ["internal_server_error", 500, "TEMPORARY", true],
  ] as const)(
    "classifies the %s response without exposing its message",
    async (name, statusCode, reason, retryable) => {
      const create = vi.fn().mockResolvedValue({
        data: null,
        error: {
          name,
          statusCode,
          message: "provider detail that must stay private",
        },
      });
      const provider = providerWith({ create });

      const rejection = await provider
        .createDomain("example.com", {
          sendingEnabled: true,
          receivingEnabled: true,
        })
        .catch((error: unknown) => error);

      expect(rejection).toMatchObject({
        code: `RESEND_${name.toUpperCase()}`,
        reason,
        retryable,
      });
      expect(rejection).not.toHaveProperty(
        "message",
        expect.stringContaining("provider detail"),
      );
    },
  );
});

describe("Resend failures", () => {
  it.each([
    [400, "API key is invalid", "RESEND_INVALID_API_KEY", "INVALID_CREDENTIAL"],
    [403, "You have reached the domain limit of your plan. Upgrade to add more.", "RESEND_DOMAIN_LIMIT_REACHED", "INVALID_INPUT"],
    [403, "The example.com domain has been registered already.", "RESEND_DOMAIN_REGISTERED_ELSEWHERE", "INVALID_INPUT"],
    [400, "Something else is wrong with re_secret_value", "RESEND_VALIDATION_ERROR", "INVALID_INPUT"],
  ])("tells one validation error from another: %s %s", (statusCode, message, code, reason) => {
    const failure = providerFailure({ name: "validation_error", statusCode, message });
    expect(failure).toMatchObject({ code, reason, retryable: false });
    expect(failure.message).toBe(code);
  });

  it("make a code only from a plain error name, never from text that could quote the request", () => {
    expect(providerFailure({ name: "invalid_api_key", statusCode: 401 })).toMatchObject({
      code: "RESEND_INVALID_API_KEY",
      reason: "INVALID_CREDENTIAL",
    });
    const quoted = providerFailure({ name: "invalid_api_key re_secret_value", statusCode: 401 });
    expect(quoted.code).toBe("RESEND_REQUEST_FAILED");
    expect(quoted.message).not.toMatch(/secret/i);
    expect(providerFailure({ name: "x".repeat(65), statusCode: 400 }).code).toBe("RESEND_REQUEST_FAILED");
    expect(providerFailure(null)).toMatchObject({ code: "RESEND_REQUEST_FAILED" });
  });
});
