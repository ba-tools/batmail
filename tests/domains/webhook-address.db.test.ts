/**
 * Changing the install's webhook address: Settings shows which domains'
 * provider webhooks still point at the old one, and one action points them
 * all at the new one. Queue-read providers (SES) need no address and are
 * left alone; one domain failing doesn't stop the rest. Runs on the
 * throwaway loopback Postgres; the provider is in memory.
 */
import crypto from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const world = vi.hoisted(() => ({
  webhookBaseUrl: "https://hooks-old.example.net" as string | undefined,
  webhooks: new Map<string, { endpoint: string }>(),
  failFor: new Set<string>(),
}));

vi.mock("@/platform/config/web-environment", () => ({
  getWebEnvironment: () => ({ webhookBaseUrl: world.webhookBaseUrl, cloudflareDns: null }),
}));

vi.mock("@/platform/email-providers/registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/email-providers/registry")>();
  const { MailProviderError } = await import("@/platform/email-providers/mail-provider");
  return {
    ...original,
    adapterFor(name: string) {
      return {
        provider: name,
        checkCredential: async () => ["receiving", "sending", "domain_setup"],
        domainSetup: {
          name,
          async getWebhook(id: string) {
            return { provider: name, id, endpoint: world.webhooks.get(id)?.endpoint ?? "", status: "ENABLED", events: [] };
          },
          async findWebhookByEndpoint() {
            return null;
          },
          async configureWebhook(input: { providerWebhookId?: string | null; providerDomainId: string; endpoint: string }) {
            if (world.failFor.has(input.providerDomainId)) {
              throw new MailProviderError("RESEND_APPLICATION_ERROR", true, "TEMPORARY");
            }
            const id = input.providerWebhookId ?? `wh-${crypto.randomUUID()}`;
            world.webhooks.set(id, { endpoint: input.endpoint });
            return {
              provider: name,
              id,
              endpoint: input.endpoint,
              status: "ENABLED",
              events: ["email.received"],
              signingSecret: "whsec_same_secret",
            };
          },
          async removeWebhook(id: string) {
            world.webhooks.delete(id);
          },
        },
      };
    },
  };
});

import { prisma } from "@/platform/db/prisma";
import { credentialPurposeFor, webhookSecretPurposeFor } from "@/platform/email-providers/registry";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { webhookEndpointFor } from "@/modules/domains/infrastructure/domain-control";
import {
  describeWebhookAddress,
  reregisterWebhooks,
} from "@/modules/domains/infrastructure/webhook-address";
import { testContext } from "../support/context";

const ctx = testContext();

describe("the webhook address", () => {
  const run = crypto.randomBytes(4).toString("hex");

  async function connection(provider: string, label: string) {
    return prisma.$transaction(async (transaction) => {
      const created = await transaction.providerConnection.create({
        data: {
          provider,
          name: `${provider} ${label} ${run}`,
          capabilities: ["receiving", "sending", "domain_setup"],
          checkedAt: new Date(),
        },
      });
      const vaultItemId = await createVaultItem(transaction, ctx, {
        purpose: credentialPurposeFor(provider),
        plaintext: provider === "ses" ? JSON.stringify({ accessKeyId: "AKIAEXAMPLE", secretAccessKey: "x", region: "eu-west-1" }) : "re_test_key",
      });
      await transaction.providerConnectionCredential.create({
        data: { connectionId: created.id, vaultItemId, verifiedAt: new Date() },
      });
      return created.id;
    });
  }

  /** A domain in use whose webhook was registered at the old address. */
  async function domain(label: string, provider = "resend", lifecycle: "ACTIVE" | "ARCHIVED" = "ACTIVE") {
    const name = `${label}.${run}.webhooks.example`;
    const connectionId = await connection(provider, label);
    const row = await prisma.domain.create({
      data: {
        name,
        receivingConnectionId: connectionId,
        sendingConnectionId: connectionId,
        receivingEnabled: true,
        sendingEnabled: true,
        verified: true,
        verificationStatus: "VERIFIED",
      },
    });
    const providerDomainId = `pd-${label}-${run}`;
    const webhookId = provider === "ses" ? null : `wh-${label}-${run}`;
    const endpoint = webhookId ? webhookEndpointFor("https://hooks-old.example.net", provider, row.id) : null;
    if (webhookId) world.webhooks.set(webhookId, { endpoint: endpoint! });
    const secret = webhookId
      ? await prisma.$transaction((transaction) =>
          createVaultItem(transaction, ctx, { purpose: webhookSecretPurposeFor(provider), plaintext: "whsec_same_secret" }),
        )
      : null;
    await prisma.domainProviderSetup.create({
      data: {
        domainId: row.id,
        connectionId,
        provider,
        providerDomainId,
        providerState: { createdHere: true },
        webhookId,
        webhookEndpoint: endpoint,
        webhookSecretVaultItemId: secret,
        verificationStatus: "VERIFIED",
        receivingEnabled: true,
        sendingEnabled: true,
      },
    });
    if (lifecycle === "ARCHIVED") {
      await prisma.domain.update({
        where: { id: row.id },
        data: { lifecycle: "ARCHIVING" },
      });
      await prisma.domain.update({
        where: { id: row.id },
        data: {
          lifecycle: "ARCHIVED",
          archivedAt: new Date(),
          receivingConnectionId: null,
          sendingConnectionId: null,
          receivingEnabled: false,
          sendingEnabled: false,
          verified: false,
        },
      });
    }
    return { id: row.id, name, providerDomainId, webhookId };
  }

  beforeEach(() => {
    world.webhookBaseUrl = "https://hooks-old.example.net";
    world.failFor.clear();
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it("says nothing is out of date while the address is unchanged, and lists only domains with webhooks", async () => {
    const shop = await domain("shop");
    await domain("queue", "ses");
    const status = await describeWebhookAddress(ctx);
    expect(status.webhookBaseUrl).toBe("https://hooks-old.example.net");
    expect(status.outdated).toBe(0);
    expect(status.domains).toEqual([{ id: shop.id, name: shop.name, setups: [{ provider: "resend", current: true }] }]);
  });

  it("points every domain's webhooks at a new address, leaving SES and archives alone", async () => {
    const news = await domain("news");
    const archived = await domain("old", "resend", "ARCHIVED");
    world.webhookBaseUrl = "https://hooks-new.example.net/";
    const stale = await describeWebhookAddress(ctx);
    expect(stale.webhookBaseUrl).toBe("https://hooks-new.example.net");
    // shop and news (Resend, in use); the SES domain needs no webhook.
    expect(stale.outdated).toBe(2);
    expect(stale.domains.map((item) => item.id)).not.toContain(archived.id);

    const result = await reregisterWebhooks(ctx);
    expect(result.webhookBaseUrl).toBe("https://hooks-new.example.net");
    expect(result.domains.every((item) => item.ok)).toBe(true);
    expect(result.domains.map((item) => item.id)).toContain(news.id);
    expect(result.domains.map((item) => item.id)).not.toContain(archived.id);
    expect(world.webhooks.get(news.webhookId!)?.endpoint).toBe(`https://hooks-new.example.net/api/webhooks/resend/${news.id}`);
    // The archive's webhook is untouched.
    expect(world.webhooks.get(archived.webhookId!)?.endpoint).toContain("hooks-old.example.net");
    const setup = await prisma.domainProviderSetup.findFirstOrThrow({ where: { domainId: news.id } });
    expect(setup.webhookEndpoint).toBe(`https://hooks-new.example.net/api/webhooks/resend/${news.id}`);
    expect((await describeWebhookAddress(ctx)).outdated).toBe(0);
    expect(
      await prisma.auditEvent.count({ where: { targetId: news.id, action: "domain.webhook.configure" } }),
    ).toBe(1);
  });

  it("keeps going when one domain's provider fails, and names that domain by code", async () => {
    const broken = await domain("broken");
    const fine = await domain("fine");
    world.webhookBaseUrl = "https://hooks-third.example.net";
    world.failFor.add(broken.providerDomainId);
    const result = await reregisterWebhooks(ctx);
    expect(result.domains.find((item) => item.id === broken.id)).toMatchObject({
      ok: false,
      errorCode: "DOMAIN_PROVIDER_TEMPORARILY_UNAVAILABLE",
    });
    expect(result.domains.find((item) => item.id === fine.id)).toMatchObject({ ok: true, errorCode: null });
    const status = await describeWebhookAddress(ctx);
    expect(status.domains.find((item) => item.id === broken.id)?.setups).toEqual([{ provider: "resend", current: false }]);
    expect(status.outdated).toBe(1);
  });

  it("refuses when the install has no webhook address", async () => {
    world.webhookBaseUrl = undefined;
    expect((await describeWebhookAddress(ctx)).webhookBaseUrl).toBeNull();
    await expect(reregisterWebhooks(ctx)).rejects.toMatchObject({ code: "WEBHOOK_BASE_URL_MISSING" });
  });
});
