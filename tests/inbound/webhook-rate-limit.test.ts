import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Webhook } from "svix";
import {
  WebhookRateLimiter,
  type WebhookRateLimits,
} from "@/modules/inbound/domain/webhook-rate-limit";

const mocks = vi.hoisted(() => ({
  setupFindFirst: vi.fn(),
  setupUpdateMany: vi.fn(),
  accountFindFirst: vi.fn(),
  recordReceipt: vi.fn(),
  resolveWebhookSecret: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    domainProviderSetup: { findFirst: mocks.setupFindFirst, updateMany: mocks.setupUpdateMany },
    account: { findFirst: mocks.accountFindFirst },
  },
}));

vi.mock("@/modules/inbound/infrastructure/inbound-receipts", () => ({
  InboundIngestionError: class InboundIngestionError extends Error {},
  recordWebhookReceipt: mocks.recordReceipt,
}));

vi.mock("@/platform/vault/infrastructure/domain-secrets", () => ({
  resolveSetupWebhookSecret: mocks.resolveWebhookSecret,
}));

import { handleProviderWebhook } from "@/modules/inbound/infrastructure/provider-webhook";
import { testSystemContext } from "../support/context";

const SMALL: WebhookRateLimits = {
  perSource: { capacity: 5, refillPerSecond: 1 },
  perDomain: { capacity: 8, refillPerSecond: 2 },
  refusedCost: 3,
  maxTracked: 100,
};

describe("webhook rate limits", () => {
  it("lets a burst through, then asks the source to come back later", () => {
    const limiter = new WebhookRateLimiter(SMALL);
    for (let index = 0; index < 5; index += 1) {
      expect(limiter.take({ source: "192.0.2.1", domain: "a", now: 0 })).toEqual({ allowed: true });
    }
    expect(limiter.take({ source: "192.0.2.1", domain: "a", now: 0 })).toEqual({
      allowed: false,
      retryAfterSeconds: 1,
    });
    // One second earns one request back.
    expect(limiter.take({ source: "192.0.2.1", domain: "a", now: 1_000 })).toEqual({ allowed: true });
    expect(limiter.take({ source: "192.0.2.1", domain: "a", now: 1_000 }).allowed).toBe(false);
  });

  it("keeps sources apart, and caps one domain's webhook whoever calls it", () => {
    const limiter = new WebhookRateLimiter(SMALL);
    for (let index = 0; index < 5; index += 1) limiter.take({ source: "192.0.2.1", domain: "a", now: 0 });
    expect(limiter.take({ source: "192.0.2.1", domain: "a", now: 0 }).allowed).toBe(false);
    // Another source still gets in, until the domain's own bucket is empty.
    expect(limiter.take({ source: "192.0.2.2", domain: "a", now: 0 }).allowed).toBe(true);
    expect(limiter.take({ source: "192.0.2.2", domain: "a", now: 0 }).allowed).toBe(true);
    expect(limiter.take({ source: "192.0.2.2", domain: "a", now: 0 }).allowed).toBe(true);
    expect(limiter.take({ source: "192.0.2.3", domain: "a", now: 0 }).allowed).toBe(false);
    // Another domain is untouched.
    expect(limiter.take({ source: "192.0.2.3", domain: "b", now: 0 }).allowed).toBe(true);
  });

  it("slows a source that keeps sending refused requests, and no one else", () => {
    const limiter = new WebhookRateLimiter(SMALL);
    expect(limiter.take({ source: "198.51.100.9", domain: "a", now: 0 }).allowed).toBe(true);
    limiter.refused({ source: "198.51.100.9", now: 0 });
    expect(limiter.take({ source: "198.51.100.9", domain: "a", now: 0 }).allowed).toBe(true);
    limiter.refused({ source: "198.51.100.9", now: 0 });
    const refused = limiter.take({ source: "198.51.100.9", domain: "a", now: 0 });
    expect(refused.allowed).toBe(false);
    if (!refused.allowed) expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(3);
    expect(limiter.take({ source: "192.0.2.1", domain: "a", now: 0 }).allowed).toBe(true);
  });

  it("keeps a bounded number of buckets", () => {
    const limiter = new WebhookRateLimiter({ ...SMALL, maxTracked: 4 });
    for (let index = 0; index < 50; index += 1) {
      limiter.take({ source: `192.0.2.${index}`, domain: "a", now: 0 });
    }
    expect((limiter as unknown as { buckets: Map<string, unknown> }).buckets.size).toBeLessThanOrEqual(4);
  });
});

const secret = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;
const domainId = "00000000-0000-4000-8000-00000000d0b2";
const setup = {
  id: "setup-b",
  domainId,
  provider: "resend",
  connectionId: "connection-b",
  webhookSecretVaultItemId: "vault-webhook-b",
  domain: { receivingConnectionId: "connection-b", lifecycle: "ACTIVE", receivingSince: null },
};

function request(source: string, signed: boolean, eventId = `evt-${Math.random()}`) {
  const body = JSON.stringify({ type: "email.received", data: { email_id: eventId, to: ["owner@example.com"] } });
  const headers: Record<string, string> = { "content-type": "application/json", "x-forwarded-for": source };
  if (signed) {
    const now = new Date();
    headers["svix-id"] = eventId;
    headers["svix-timestamp"] = String(Math.floor(now.getTime() / 1000));
    headers["svix-signature"] = new Webhook(secret).sign(eventId, now, body);
  }
  return new NextRequest(`http://localhost/api/webhooks/resend/${domainId}`, { method: "POST", body, headers });
}

describe("the webhook route under a rate limit", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.setupFindFirst.mockResolvedValue(setup);
    mocks.setupUpdateMany.mockResolvedValue({ count: 1 });
    mocks.accountFindFirst.mockResolvedValue({ id: "account-b" });
    mocks.resolveWebhookSecret.mockResolvedValue(secret);
    mocks.recordReceipt.mockResolvedValue({ status: "queued", receiptId: "receipt-b" });
  });

  it("answers 429 with Retry-After before touching the database, and still verifies what it lets through", async () => {
    const limiter = new WebhookRateLimiter(SMALL);
    const now = () => 0;
    const ctx = testSystemContext("webhook");
    // An unsigned request inside the limit is still refused for its signature.
    const unsigned = await handleProviderWebhook(ctx, request("192.0.2.10", false), "resend", domainId, { limiter, now });
    expect(unsigned.status).toBe(401);
    expect(mocks.recordReceipt).not.toHaveBeenCalled();

    const signed = await handleProviderWebhook(ctx, request("192.0.2.10", true), "resend", domainId, { limiter, now });
    expect(signed.status).toBe(200);
    expect(mocks.recordReceipt).toHaveBeenCalledTimes(1);

    // Two requests plus one refusal used the source's five.
    mocks.setupFindFirst.mockClear();
    const limited = await handleProviderWebhook(ctx, request("192.0.2.10", true), "resend", domainId, { limiter, now });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
    await expect(limited.json()).resolves.toEqual({ error: "Too many requests" });
    expect(mocks.setupFindFirst).not.toHaveBeenCalled();
    expect(mocks.resolveWebhookSecret).toHaveBeenCalledTimes(2);
    expect(mocks.recordReceipt).toHaveBeenCalledTimes(1);

    // The provider's own servers, from another address, carry on.
    const other = await handleProviderWebhook(ctx, request("192.0.2.11", true), "resend", domainId, { limiter, now });
    expect(other.status).toBe(200);
  });

  it("charges a malformed or unknown domain to its source without a lookup", async () => {
    const limiter = new WebhookRateLimiter(SMALL);
    const now = () => 0;
    const ctx = testSystemContext("webhook");
    const first = await handleProviderWebhook(ctx, request("192.0.2.20", true), "resend", "not-a-domain", { limiter, now });
    expect(first.status).toBe(404);
    const second = await handleProviderWebhook(ctx, request("192.0.2.20", true), "resend", "not-a-domain", { limiter, now });
    expect(second.status).toBe(404);
    // Each refusal cost three more: the source has nothing left.
    const third = await handleProviderWebhook(ctx, request("192.0.2.20", true), "resend", "not-a-domain", { limiter, now });
    expect(third.status).toBe(429);
    expect(mocks.setupFindFirst).not.toHaveBeenCalled();
  });
});
