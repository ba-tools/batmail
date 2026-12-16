import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Webhook } from "svix";

const mocks = vi.hoisted(() => ({
  setupFindFirst: vi.fn(),
  setupUpdateMany: vi.fn(),
  accountFindFirst: vi.fn(),
  recordReceipt: vi.fn(),
  recordDeliveryEvent: vi.fn(),
  resolveWebhookSecret: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    domainProviderSetup: {
      findFirst: mocks.setupFindFirst,
      updateMany: mocks.setupUpdateMany,
    },
    account: {
      findFirst: mocks.accountFindFirst,
    },
  },
}));

vi.mock("@/modules/inbound/infrastructure/inbound-receipts", () => ({
  InboundIngestionError: class InboundIngestionError extends Error {
    constructor(public readonly code: string) {
      super(code);
    }
  },
  recordWebhookReceipt: mocks.recordReceipt,
}));

vi.mock("@/modules/outbound/infrastructure/delivery-events", () => ({
  DeliveryEventError: class DeliveryEventError extends Error {
    constructor(public readonly code: string) {
      super(code);
    }
  },
  recordDeliveryEvent: mocks.recordDeliveryEvent,
}));

vi.mock("@/platform/vault/infrastructure/domain-secrets", () => ({
  resolveSetupWebhookSecret: mocks.resolveWebhookSecret,
}));

import { POST } from "@/app/api/webhooks/resend/[domainId]/route";
const secret = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const domainId = "00000000-0000-4000-8000-00000000d0a1";
const setup = {
  id: "setup-a",
  domainId,
  provider: "resend",
  connectionId: "connection-a",
  webhookSecretVaultItemId: "vault-webhook-a",
  domain: { receivingConnectionId: "connection-a", lifecycle: "ACTIVE", receivingSince: null },
};
const payload = JSON.stringify({
  type: "email.received",
  data: {
    email_id: "provider-email-1",
    to: ["owner@example.com"],
  },
});

function signedRequest(
  body = payload,
  timestamp = new Date(),
  eventId = "event-1",
) {
  const signature = new Webhook(secret).sign(eventId, timestamp, body);
  return new NextRequest(`http://localhost/api/webhooks/resend/${domainId}`, {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "svix-id": eventId,
      "svix-timestamp": Math.floor(timestamp.getTime() / 1000).toString(),
      "svix-signature": signature,
    },
  });
}

const params = { params: Promise.resolve({ domainId }) };

describe("Resend webhook boundary", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.setupFindFirst.mockResolvedValue(setup);
    mocks.setupUpdateMany.mockResolvedValue({ count: 1 });
    mocks.accountFindFirst.mockResolvedValue({ id: "account-a" });
    mocks.resolveWebhookSecret.mockResolvedValue(secret);
    mocks.recordReceipt.mockResolvedValue({
      status: "queued",
      receiptId: "receipt-a",
    });
  });

  it("fails closed when the domain has no signing secret", async () => {
    mocks.resolveWebhookSecret.mockResolvedValue(null);

    const response = await POST(signedRequest(), params);

    expect(response.status).toBe(503);
    expect(mocks.recordReceipt).not.toHaveBeenCalled();
    expect(mocks.setupUpdateMany).not.toHaveBeenCalled();
  });

  it("fails closed when the signing secret cannot be read", async () => {
    mocks.resolveWebhookSecret.mockRejectedValue(new Error("vault locked"));

    const response = await POST(signedRequest(), params);

    expect(response.status).toBe(503);
    expect(mocks.recordReceipt).not.toHaveBeenCalled();
  });

  it("looks the setup up by domain and provider", async () => {
    await POST(signedRequest(), params);

    expect(mocks.setupFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { domainId, provider: "resend", domain: { lifecycle: { not: "DELETED" } } } }),
    );
    expect(mocks.resolveWebhookSecret).toHaveBeenCalledWith(
      expect.objectContaining({ actor: "system", source: "webhook" }),
      setup,
    );
  });

  it("answers 404 for an unknown or malformed domain", async () => {
    mocks.setupFindFirst.mockResolvedValue(null);
    expect((await POST(signedRequest(), params)).status).toBe(404);

    const malformed = await POST(signedRequest(), {
      params: Promise.resolve({ domainId: "domain-a" }),
    });
    expect(malformed.status).toBe(404);
    expect(mocks.recordReceipt).not.toHaveBeenCalled();
  });

  it("rejects oversized bodies before database or signature work", async () => {
    const response = await POST(
      new NextRequest(`http://localhost/api/webhooks/resend/${domainId}`, {
        method: "POST",
        body: "x".repeat(256 * 1024 + 1),
      }),
      params,
    );

    expect(response.status).toBe(413);
    expect(mocks.setupFindFirst).not.toHaveBeenCalled();
    expect(mocks.recordReceipt).not.toHaveBeenCalled();
  });

  it("rejects missing or invalid signatures", async () => {
    const response = await POST(
      new NextRequest(`http://localhost/api/webhooks/resend/${domainId}`, {
        method: "POST",
        body: payload,
      }),
      params,
    );

    expect(response.status).toBe(401);
    expect(mocks.recordReceipt).not.toHaveBeenCalled();
    expect(mocks.setupUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects a correctly signed payload outside the replay window", async () => {
    const staleTimestamp = new Date(Date.now() - 6 * 60 * 1000);

    const response = await POST(signedRequest(payload, staleTimestamp), params);

    expect(response.status).toBe(401);
    expect(mocks.recordReceipt).not.toHaveBeenCalled();
  });

  it("queues verified identifiers without calling the provider", async () => {
    const response = await POST(signedRequest(), params);

    expect(response.status).toBe(200);
    expect(mocks.recordReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ actor: "system", source: "webhook" }),
      expect.objectContaining({
        domainId,
        connectionId: "connection-a",
        provider: "resend",
        providerMessageId: "provider-email-1",
        providerEventId: "event-1",
        payloadHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
    expect(mocks.setupUpdateMany).toHaveBeenCalledWith({
      where: { id: "setup-a" },
      data: {
        webhookStatus: "ENABLED",
        webhookLastValidAt: expect.any(Date),
      },
    });
    await expect(response.json()).resolves.toEqual({
      received: true,
      queued: true,
      duplicate: false,
    });
  });

  it("ignores received mail from a connection that is not the domain's receiver", async () => {
    mocks.setupFindFirst.mockResolvedValue({
      ...setup,
      domain: { receivingConnectionId: "connection-other", lifecycle: "ACTIVE", receivingSince: null },
    });

    const response = await POST(signedRequest(), params);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      received: true,
      ignored: true,
    });
    expect(mocks.recordReceipt).not.toHaveBeenCalled();
  });

  it("stores nothing for mail to an address with no mailbox", async () => {
    mocks.accountFindFirst.mockResolvedValue(null);

    const response = await POST(signedRequest(), params);

    await expect(response.json()).resolves.toEqual({
      received: true,
      matched: false,
    });
    expect(mocks.recordReceipt).not.toHaveBeenCalled();
  });

  it("acknowledges an idempotent duplicate", async () => {
    mocks.recordReceipt.mockResolvedValue({
      status: "duplicate",
      receiptId: "receipt-a",
    });

    const response = await POST(signedRequest(), params);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      received: true,
      queued: true,
      duplicate: true,
    });
  });

  it("records a signed delivery event for the provider", async () => {
    mocks.recordDeliveryEvent.mockResolvedValue({
      duplicate: false,
      matched: true,
    });
    const body = JSON.stringify({
      type: "email.delivered",
      created_at: "2026-11-15T10:00:00.000Z",
      data: { email_id: "provider-sent-1" },
    });

    const response = await POST(signedRequest(body), params);

    expect(response.status).toBe(200);
    expect(mocks.recordDeliveryEvent).toHaveBeenCalledWith(
      expect.objectContaining({ actor: "system", source: "webhook" }),
      expect.objectContaining({
        domainId,
        provider: "resend",
        event: expect.objectContaining({
          providerEventId: "event-1",
          providerMessageId: "provider-sent-1",
          status: "DELIVERED",
        }),
      }),
    );
    expect(mocks.recordReceipt).not.toHaveBeenCalled();
  });

  it("returns 5xx so Resend retries transient processing failures", async () => {
    mocks.recordReceipt.mockRejectedValue(new Error("database unavailable"));

    const response = await POST(signedRequest(), params);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: "Webhook processing unavailable",
    });
  });
});
