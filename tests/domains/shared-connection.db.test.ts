/**
 * Any number of domains can use one Resend account: mail is fetched with its
 * key, so setting a domain up makes no webhook there. DNS records are looked
 * up by Batmail, and the provider is asked once they are all there. Runs on
 * the throwaway loopback Postgres; the provider and DNS are in memory.
 */
import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

type Status = "NOT_STARTED" | "PENDING" | "VERIFIED" | "FAILED";
type Held = { id: string; name: string; status: Status; sending: boolean; receiving: boolean };

const world = vi.hoisted(() => ({
  domains: new Map<string, Held>(),
  webhooks: [] as string[],
  asked: 0,
  verifies: 0,
  /** What a lookup finds for each record type; null: nothing answered. */
  dns: {} as Record<string, { status: string; value: string | null } | null>,
  down: false,
}));

vi.mock("@/platform/config/web-environment", () => ({
  getWebEnvironment: () => ({ webhookBaseUrl: "https://hooks.example.net", cloudflareDns: null }),
}));

vi.mock("@/platform/email-providers/registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/email-providers/registry")>();
  const { MailProviderError } = await import("@/platform/email-providers/mail-provider");
  const snapshot = (domain: Held) => ({
    provider: "resend",
    id: domain.id,
    name: domain.name,
    region: "eu-west-1",
    verificationStatus: domain.status,
    sendingEnabled: domain.sending,
    receivingEnabled: domain.receiving,
    records: [
      { record: "DKIM", name: "resend._domainkey", type: "TXT", value: "p=KEY", ttl: "Auto", priority: null, status: domain.status },
      { record: "Receiving", name: "@", type: "MX", value: "inbound.example.net", ttl: "Auto", priority: 10, status: domain.status },
    ],
  });
  const domainSetup = {
    name: "resend",
    removeDeletesDomain: true,
    async findDomainByName(name: string) {
      const found = [...world.domains.values()].find((domain) => domain.name === name);
      return found ? snapshot(found) : null;
    },
    async createDomain(name: string, input: { sendingEnabled: boolean; receivingEnabled: boolean }) {
      const domain: Held = {
        id: `pd-${crypto.randomUUID()}`,
        name,
        status: "NOT_STARTED",
        sending: input.sendingEnabled,
        receiving: input.receivingEnabled,
      };
      world.domains.set(domain.id, domain);
      return snapshot(domain);
    },
    async getDomain(id: string) {
      world.asked += 1;
      if (world.down) throw new MailProviderError("RESEND_APPLICATION_ERROR", true, "TEMPORARY");
      return snapshot(world.domains.get(id)!);
    },
    async configureDomainCapabilities(id: string) {
      return snapshot(world.domains.get(id)!);
    },
    async verifyDomain(id: string) {
      world.verifies += 1;
      if (world.down) throw new MailProviderError("RESEND_APPLICATION_ERROR", true, "TEMPORARY");
      world.domains.get(id)!.status = "PENDING";
      return snapshot(world.domains.get(id)!);
    },
    async getWebhook(id: string) {
      return { provider: "resend", id, endpoint: "", status: "ENABLED", events: [] };
    },
    async findWebhookByEndpoint() {
      return null;
    },
    async configureWebhook(input: { endpoint: string }) {
      world.webhooks.push(input.endpoint);
      return {
        provider: "resend",
        id: `wh-${crypto.randomUUID()}`,
        endpoint: input.endpoint,
        status: "ENABLED",
        events: ["email.received"],
        signingSecret: "whsec_example",
      };
    },
    async removeWebhook() {},
  };
  return {
    ...original,
    adapterFor: () => ({ provider: "resend", checkCredential: async () => ["receiving", "sending", "domain_setup"], domainSetup }),
  };
});

vi.mock("@/modules/domains/infrastructure/record-lookup", () => ({
  lookUpRecords: async (_domain: string, records: Array<{ type: string }>) =>
    records.map((record) => world.dns[record.type] ?? null),
}));

import { prisma } from "@/platform/db/prisma";
import { credentialPurposeFor } from "@/platform/email-providers/registry";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import {
  configureDomainWebhookControl,
  createDomainControl,
} from "@/modules/domains/infrastructure/domain-control";
import { checkDomainVerification, startDomainCheck } from "@/modules/domains/infrastructure/verification-check";
import { describeWebhookAddress } from "@/modules/domains/infrastructure/webhook-address";
import { testContext } from "../support/context";

const ctx = testContext();

async function connection() {
  return prisma.$transaction(async (transaction) => {
    const created = await transaction.providerConnection.create({
      data: {
        provider: "resend",
        name: `Resend ${crypto.randomBytes(4).toString("hex")}`,
        capabilities: ["receiving", "sending", "domain_setup"],
        checkedAt: new Date(),
      },
    });
    const vaultItemId = await createVaultItem(transaction, ctx, {
      purpose: credentialPurposeFor("resend"),
      plaintext: "re_test_key",
    });
    await transaction.providerConnectionCredential.create({
      data: { connectionId: created.id, vaultItemId, verifiedAt: new Date() },
    });
    return created.id;
  });
}

async function add(connectionId: string, label: string) {
  const choice = { provider: "resend" as const, connectionId };
  return createDomainControl(ctx, {
    name: `${label}-${crypto.randomBytes(4).toString("hex")}.example.com`,
    receiving: choice,
    sending: choice,
  });
}

const stored = (domainId: string) =>
  prisma.domain.findUniqueOrThrow({
    where: { id: domainId },
    select: {
      verified: true,
      verificationStatus: true,
      providerSetups: { select: { verificationStatus: true, webhookId: true } },
      dnsRecords: { select: { status: true } },
    },
  });

beforeEach(() => {
  world.webhooks = [];
  world.asked = 0;
  world.down = false;
});

describe("several domains on one Resend account", () => {
  it("sets each up without a webhook, and counts none as out of date", async () => {
    const connectionId = await connection();
    const first = await add(connectionId, "first");
    const second = await add(connectionId, "second");
    expect(world.webhooks).toEqual([]);
    for (const domain of [first, second]) {
      expect((await stored(domain.id)).providerSetups).toEqual([{ verificationStatus: "NOT_STARTED", webhookId: null }]);
    }
    const listed = (await describeWebhookAddress(ctx)).domains.map((domain) => domain.id);
    expect(listed).not.toContain(first.id);
    expect(listed).not.toContain(second.id);
  });

  it("makes a webhook when asked, but not for an account several domains share", async () => {
    const connectionId = await connection();
    const only = await add(connectionId, "only");
    await configureDomainWebhookControl(ctx, only.id);
    expect(world.webhooks).toHaveLength(1);

    const shared = await connection();
    const first = await add(shared, "first");
    await add(shared, "second");
    await expect(configureDomainWebhookControl(ctx, first.id)).rejects.toMatchObject({ code: "DOMAIN_CONNECTION_IN_USE" });
    expect(world.webhooks).toHaveLength(1);
  });
});

const FOUND = { status: "FOUND", value: null };
const MISSING = { status: "MISSING", value: null };

/** Makes the next look due, as if its time had come. */
const due = (id: string) => prisma.domain.update({ where: { id }, data: { dnsCheckNextAt: new Date(Date.now() - 1000) } });
const check = (id: string) =>
  prisma.domain.findUniqueOrThrow({
    where: { id },
    select: { verified: true, verificationStatus: true, dnsCheckStartedAt: true, dnsCheckedAt: true, dnsCheckNextAt: true },
  });
const lookups = async (id: string) =>
  Object.fromEntries(
    (await prisma.domainDnsRecord.findMany({ where: { domainId: id } })).map((record) => [
      record.type,
      [record.lookupStatus, record.lookupValue],
    ]),
  );

describe("looking the DNS records up", () => {
  beforeEach(() => {
    world.asked = 0;
    world.verifies = 0;
    world.down = false;
    world.dns = {};
  });

  it("asks the provider once, when every record is there, and follows it until it confirms", async () => {
    const domain = await add(await connection(), "dns");
    const held = [...world.domains.values()].find((entry) => entry.name === domain.name)!;

    // The owner hasn't said the records are added yet.
    await checkDomainVerification(ctx, domain.id);
    expect(await check(domain.id)).toMatchObject({ dnsCheckStartedAt: null, dnsCheckedAt: null });

    world.dns = { TXT: FOUND, MX: { status: "WRONG", value: "mail.example.org" } };
    const view = await startDomainCheck(ctx, domain.id);
    expect(view?.dnsCheck).toMatchObject({ startedAt: expect.any(Date), checkedAt: expect.any(Date), nextAt: expect.any(Date) });
    expect(await lookups(domain.id)).toEqual({ TXT: ["FOUND", null], MX: ["WRONG", "mail.example.org"] });
    const { dnsCheckedAt, dnsCheckNextAt } = await check(domain.id);
    expect(dnsCheckNextAt!.getTime() - dnsCheckedAt!.getTime()).toBe(5 * 60_000);

    // Not due yet, then due with a record still missing: the provider isn't asked.
    world.dns = { TXT: FOUND, MX: MISSING };
    await checkDomainVerification(ctx, domain.id);
    expect((await lookups(domain.id)).MX).toEqual(["WRONG", "mail.example.org"]);
    await due(domain.id);
    await checkDomainVerification(ctx, domain.id);
    expect((await lookups(domain.id)).MX).toEqual(["MISSING", null]);
    expect([world.verifies, world.asked]).toEqual([0, 0]);

    // All there: asked to verify, once, then read.
    world.dns = { TXT: FOUND, MX: FOUND };
    await due(domain.id);
    await checkDomainVerification(ctx, domain.id);
    expect(await stored(domain.id)).toMatchObject({ verified: false, verificationStatus: "PENDING" });
    await due(domain.id);
    await checkDomainVerification(ctx, domain.id);
    expect([world.verifies, world.asked]).toEqual([1, 1]);

    held.status = "VERIFIED";
    await due(domain.id);
    await checkDomainVerification(ctx, domain.id);
    expect(await stored(domain.id)).toEqual({
      verified: true,
      verificationStatus: "VERIFIED",
      providerSetups: [{ verificationStatus: "VERIFIED", webhookId: null }],
      dnsRecords: [{ status: "VERIFIED" }, { status: "VERIFIED" }],
    });
    expect((await check(domain.id)).dnsCheckNextAt).toBeNull();
    expect(world.verifies).toBe(1);
  });

  it("stops after three days, and starts over when the owner asks again", async () => {
    const domain = await add(await connection(), "late");
    world.dns = { TXT: MISSING, MX: MISSING };
    await startDomainCheck(ctx, domain.id);
    const days = (count: number) => new Date(Date.now() - count * 24 * 60 * 60_000);
    await prisma.domain.update({ where: { id: domain.id }, data: { dnsCheckStartedAt: days(1), dnsCheckNextAt: days(1) } });
    await checkDomainVerification(ctx, domain.id);
    const hourly = await check(domain.id);
    expect(hourly.dnsCheckNextAt!.getTime() - hourly.dnsCheckedAt!.getTime()).toBe(60 * 60_000);

    await prisma.domain.update({ where: { id: domain.id }, data: { dnsCheckStartedAt: days(3) } });
    await due(domain.id);
    await checkDomainVerification(ctx, domain.id);
    expect((await check(domain.id)).dnsCheckNextAt).toBeNull();

    world.dns = { TXT: FOUND, MX: FOUND };
    await checkDomainVerification(ctx, domain.id);
    expect(world.verifies).toBe(0);
    await startDomainCheck(ctx, domain.id);
    expect(world.verifies).toBe(1);
    expect((await check(domain.id)).dnsCheckNextAt).not.toBeNull();
  });

  it("gives a provider asked late its own three days, and asks again one that gave up", async () => {
    const domain = await add(await connection(), "gaveup");
    const held = [...world.domains.values()].find((entry) => entry.name === domain.name)!;
    world.dns = { TXT: MISSING, MX: MISSING };
    await startDomainCheck(ctx, domain.id);
    world.dns = { TXT: FOUND, MX: FOUND };
    await prisma.domain.update({
      where: { id: domain.id },
      data: { dnsCheckStartedAt: new Date(Date.now() - 71.9 * 60 * 60_000), dnsCheckNextAt: new Date(Date.now() - 1000) },
    });
    await checkDomainVerification(ctx, domain.id);
    expect((await check(domain.id)).dnsCheckNextAt).not.toBeNull();

    held.status = "FAILED";
    await due(domain.id);
    await checkDomainVerification(ctx, domain.id);
    expect((await stored(domain.id)).verificationStatus).toBe("FAILED");
    await due(domain.id);
    await checkDomainVerification(ctx, domain.id);
    expect(world.verifies).toBe(2);
    expect((await stored(domain.id)).verificationStatus).toBe("PENDING");
  });

  it("says when the provider can't answer, asks it again later, and leaves an archived domain alone", async () => {
    const domain = await add(await connection(), "down");
    world.dns = { TXT: FOUND, MX: FOUND };
    world.down = true;
    await expect(startDomainCheck(ctx, domain.id)).rejects.toMatchObject({ code: "DOMAIN_PROVIDER_TEMPORARILY_UNAVAILABLE" });
    expect((await lookups(domain.id)).TXT).toEqual(["FOUND", null]);

    world.down = false;
    // Nothing answered this time: what was found stands.
    world.dns = {};
    await due(domain.id);
    await checkDomainVerification(ctx, domain.id);
    expect(world.verifies).toBe(2);
    expect((await lookups(domain.id)).TXT).toEqual(["FOUND", null]);

    const held = [...world.domains.values()].find((entry) => entry.name === domain.name)!;
    held.status = "VERIFIED";
    await due(domain.id);
    await prisma.domain.update({ where: { id: domain.id }, data: { lifecycle: "ARCHIVING" } });
    await checkDomainVerification(ctx, domain.id);
    expect((await stored(domain.id)).verificationStatus).toBe("PENDING");
  });
});
