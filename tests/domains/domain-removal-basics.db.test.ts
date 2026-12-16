/**
 * Removal safety when deleting a domain: one transaction deletes the
 * domain's addresses and mail and takes its providers away; each setup the owner ticked is then undone at
 * its provider and forgotten, and one left unticked is forgotten here and
 * stays at the provider. A provider failure leaves the cleanup unfinished,
 * listed, and holding its connection and the name, until "Finish cleanup"
 * succeeds. Runs on the throwaway loopback Postgres of the guarded
 * migration validation; the provider is in memory.
 */
import crypto from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { ProviderDomainSnapshot } from "@/platform/email-providers/mail-provider";
import { MailProviderError } from "@/platform/email-providers/mail-provider";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const provider = vi.hoisted(() => ({
  removedDomains: [] as string[],
  removedWebhooks: [] as string[],
  switchedOff: [] as string[],
  /** Every capability change asked for, in order. */
  configured: [] as Array<{ id: string; sendingEnabled: boolean; receivingEnabled: boolean }>,
  /** Adopted domains given back. */
  released: [] as Array<{ id: string; sendingEnabled: boolean; receivingEnabled: boolean }>,
  /** Acts like SES: the id is the name, removal only switches off. */
  idIsName: false,
  /** Directions a domain found by name has. */
  foundWith: { sendingEnabled: true, receivingEnabled: true },
  created: [] as string[],
  failRemoval: false,
  /** Holds removeDomain until released. */
  gate: null as Promise<void> | null,
  atGate: false,
  /** Runs once inside the next configureDomainCapabilities. */
  duringConfigure: null as null | (() => Promise<void>),
  byName: new Map<string, string>(),
  raw: new Map<string, { bytes: Uint8Array; to: string[] }>(),
}));

const objects = vi.hoisted(() => new Map<string, Uint8Array>());

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `removal-basics-${bucket}`,
  async putMailObject(input: { bucket: string; key: string; bytes: Uint8Array }) {
    objects.set(`${input.bucket}/${input.key}`, new Uint8Array(input.bytes));
  },
  async readMailObject(input: { bucket: string; key: string }) {
    const bytes = objects.get(`${input.bucket}/${input.key}`);
    if (!bytes) throw new Error("NoSuchKey");
    return bytes;
  },
  async deleteMailObject(input: { bucket: string; key: string }) {
    objects.delete(`${input.bucket}/${input.key}`);
  },
  async headMailObject() {
    return null;
  },
  async listMailObjects() {
    return [];
  },
}));

vi.mock("@/platform/email-providers/registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/email-providers/registry")>();
  const snapshot = (id: string, name: string): ProviderDomainSnapshot => ({
    provider: "resend",
    id,
    name,
    region: "us-east-1",
    verificationStatus: "VERIFIED",
    sendingEnabled: true,
    receivingEnabled: true,
    records: [],
  });
  return {
    ...original,
    adapterFor(name: string) {
      if (name !== "resend") throw new Error("wrong adapter");
      return {
        provider: "resend",
        checkCredential: async () => ["receiving", "sending", "domain_setup"],
        receiving: {
          provider: "resend",
          maxRawBytes: 40 * 1024 * 1024,
          trustedAuthServIds: [],
          async fetchRaw(notice: { providerMessageId: string }) {
            const email = provider.raw.get(notice.providerMessageId)!;
            return {
              providerMessageId: notice.providerMessageId,
              bytes: email.bytes,
              receivedAt: new Date(),
              envelopeRecipients: email.to,
              verdict: null,
            };
          },
          async acknowledge() {},
          async listRecent() {
            return { notices: [] };
          },
        },
        domainSetup: {
          name: "resend",
          get removeDeletesDomain() {
            return !provider.idIsName;
          },
          get domainIdIsName() {
            return provider.idIsName;
          },
          async findDomainByName(domainName: string) {
            const id = provider.byName.get(domainName);
            return id ? { ...snapshot(id, domainName), ...provider.foundWith } : null;
          },
          async getDomain(id: string) {
            return snapshot(id, "unused");
          },
          async releaseDomain(id: string, capabilities: { sendingEnabled: boolean; receivingEnabled: boolean }) {
            provider.released.push({ id, ...capabilities });
          },
          async createDomain(domainName: string) {
            provider.created.push(domainName);
            return snapshot(`rd-${crypto.randomUUID()}`, domainName);
          },
          async configureDomainCapabilities(id: string, input: { receivingEnabled: boolean; sendingEnabled: boolean }) {
            const during = provider.duringConfigure;
            provider.duringConfigure = null;
            if (during) await during();
            provider.configured.push({ id, ...input });
            if (!input.receivingEnabled && !input.sendingEnabled) provider.switchedOff.push(id);
            return { ...snapshot(id, "unused"), ...input };
          },
          async verifyDomain(id: string) {
            return snapshot(id, "unused");
          },
          async getWebhook(id: string) {
            return { provider: "resend", id, endpoint: "https://hooks.example", status: "ENABLED", events: [] };
          },
          async removeDomain(id: string) {
            if (provider.gate) {
              provider.atGate = true;
              await provider.gate;
            }
            if (provider.failRemoval) throw new MailProviderError("RESEND_APPLICATION_ERROR", true, "TEMPORARY");
            provider.removedDomains.push(id);
          },
          // Resend's own domain, deleted only while ticked.
          async deleteProviderDomain(id: string) {
            if (provider.gate) {
              provider.atGate = true;
              await provider.gate;
            }
            if (provider.failRemoval) throw new MailProviderError("RESEND_APPLICATION_ERROR", true, "TEMPORARY");
            provider.removedDomains.push(id);
          },
          async removeWebhook(id: string) {
            if (provider.failRemoval) throw new MailProviderError("RESEND_APPLICATION_ERROR", true, "TEMPORARY");
            provider.removedWebhooks.push(id);
          },
        },
      };
    },
  };
});

import { prisma } from "@/platform/db/prisma";
import {
  changeDomainProviders,
  createDomainControl,
  listDomainControl,
  verifyDomainControl,
} from "@/modules/domains/infrastructure/domain-control";
import {
  deleteDomain,
  describeDomainLifecycle,
  finishDomainCleanup,
  lifecycleTimings,
} from "@/modules/domains/infrastructure/domain-lifecycle";
import { createManagedAddress } from "@/modules/addresses/infrastructure/managed-addresses";
import { removeProviderConnection } from "@/modules/providers/infrastructure/provider-connections";
import { handleProviderWebhook } from "@/modules/inbound/infrastructure/provider-webhook";
import {
  credentialPurposeFor,
  webhookSecretPurposeFor,
} from "@/platform/email-providers/registry";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { recordWebhookReceipt } from "@/modules/inbound/infrastructure/inbound-receipts";
import { ingestInboundEmail } from "@/modules/inbound/infrastructure/inbound-pipeline";
import { adapterFor } from "@/platform/email-providers/registry";
import type { ReceivingProvider } from "@/platform/email-providers/capabilities";
import { buildRawEmail } from "../providers/support/mime";
import { testContext } from "../support/context";

const ctx = testContext();

describe("deleting a domain: removal safety", () => {
  const run = crypto.randomBytes(4).toString("hex");

  async function resendConnection(label: string) {
    return prisma.$transaction(async (transaction) => {
      const created = await transaction.providerConnection.create({
        data: {
          provider: "resend",
          name: `Resend ${label} ${run}`,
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

  /**
   * A live domain on its own Resend connection, with a webhook and two
   * addresses. batmail created it at Resend unless `adopted`; `legacy`
   * setups never stored Resend's domain id.
   */
  async function liveDomain(
    label: string,
    options: { ownership?: "created" | "adopted" | "unknown"; legacy?: boolean } = {},
  ) {
    const name = `${label}.${run}.removal-basics.example`;
    const connectionId = await resendConnection(label);
    const domain = await prisma.domain.create({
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
    const secret = await prisma.$transaction((transaction) =>
      createVaultItem(transaction, ctx, { purpose: webhookSecretPurposeFor("resend"), plaintext: "whsec_test" }),
    );
    const setup = await prisma.domainProviderSetup.create({
      data: {
        domainId: domain.id,
        connectionId,
        provider: "resend",
        providerDomainId: options.legacy ? null : `rd-${label}-${run}`,
        providerState:
          options.legacy || options.ownership === "unknown"
            ? {}
            : options.ownership === "adopted"
              ? { adoptedWith: { sendingEnabled: true, receivingEnabled: false } }
              : { createdHere: true },
        webhookId: `wh-${label}-${run}`,
        webhookSecretVaultItemId: secret,
        receivingEnabled: true,
        sendingEnabled: true,
      },
    });
    const accounts = await Promise.all(
      ["hello", "team"].map((local) =>
        prisma.account.create({ data: { domainId: domain.id, emailAddress: `${local}@${name}` } }),
      ),
    );
    return { name, domainId: domain.id, connectionId, setupId: setup.id, secret, accounts };
  }

  function webhook(domainId: string) {
    return handleProviderWebhook(
      ctx, new NextRequest(`https://batmail.example/api/webhooks/resend/${domainId}`, { method: "POST", body: "{}" }),
      "resend",
      domainId,
    );
  }

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * Holds the domain's lock the way a removal does, starts `work`, waits
   * until it is queued behind the lock, then removes the domain and lets go.
   */
  async function removedWhileWaiting<T>(live: { domainId: string }, work: () => Promise<T>) {
    let pending: Promise<T> | null = null;
    await prisma.$transaction(
      async (transaction) => {
        await transaction.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtextextended(${`domain-switch:${live.domainId}`}, 0))
        `;
        pending = work();
        pending.catch(() => {});
        for (let i = 0; i < 200; i += 1) {
          const [{ waiting }] = await prisma.$queryRaw<Array<{ waiting: number }>>`
            SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          `;
          if (waiting > 0) break;
          await sleep(10);
        }
        await transaction.domain.update({
          where: { id: live.domainId },
          data: { lifecycle: "DELETED", deletedAt: new Date() },
        });
      },
      { timeout: 20_000 },
    );
    return pending! as Promise<T>;
  }

  function receivingFor(): ReceivingProvider {
    return adapterFor("resend", "re_test_key").receiving!;
  }

  /**
   * Deletes the domain the way the dialog does, with every cleanup offered
   * ticked except the setups in `keep` (the old removal's defaults).
   */
  async function removeDomain(
    live: { domainId: string; name: string },
    options: { confirmName?: string; keep?: string[] } = {},
  ) {
    const plan = await describeDomainLifecycle(testContext(), live.domainId);
    const kept = new Set((options.keep ?? []).map((id) => id.replace(/^provider:/, "")));
    const cleanup = plan.cleanup
      .map((option) => option.id)
      .filter((id) => !kept.has(id.replace(/^provider(-domain)?:/, "")));
    const result = await deleteDomain(testContext(), live.domainId, {
      confirmName: options.confirmName ?? live.name,
      cleanup,
      planHash: plan.planHash,
    });
    return { done: !result.cleanup.pending, errorCode: result.cleanup.errorCode };
  }

  async function finishCleanup(domainId: string) {
    const result = await finishDomainCleanup(testContext(), domainId);
    return { done: !result.pending, errorCode: result.errorCode };
  }

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it("asks for the domain's name, and changes nothing without it", async () => {
    const live = await liveDomain("confirm");
    await expect(removeDomain(live, { confirmName: "something.else" })).rejects.toMatchObject({
      code: "DOMAIN_DELETE_CONFIRMATION",
      status: 422,
    });
    const domain = await prisma.domain.findUniqueOrThrow({ where: { id: live.domainId } });
    expect(domain.lifecycle).toBe("ACTIVE");
    expect(await prisma.account.count({ where: { domainId: live.domainId, isActive: true } })).toBe(2);
    expect(provider.removedDomains).not.toContain(`rd-confirm-${run}`);
  });

  it("cancels mail still being sent and keeps it as history, instead of waiting", async () => {
    const live = await liveDomain("sending");
    const thread = await prisma.thread.create({ data: {} });
    const message = await prisma.message.create({
      data: {
        threadId: thread.id,
        sendingAccountId: live.accounts[0]!.id,
        direction: "OUTBOUND",
        status: "STAGING",
        provider: "resend",
        fromAddress: live.accounts[0]!.emailAddress,
        subject: "Hello",
        textBody: "Hi",
        rfcMessageId: `<${crypto.randomUUID()}@${live.name}>`,
      },
    });
    const attempt = await prisma.deliveryAttempt.create({
      data: {
        messageId: message.id,
        attemptNumber: 1,
        status: "QUEUED",
        provider: "resend",
        connectionId: live.connectionId,
        providerIdempotencyKey: crypto.randomUUID(),
        requestHash: "a".repeat(64),
      },
    });
    await expect(removeDomain(live)).resolves.toEqual({ done: true, errorCode: null });
    expect(await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).toMatchObject({
      status: "CANCELLED",
      lastErrorCode: "DOMAIN_DELETED",
    });
  });

  it("deletes the addresses, undoes the ticked provider setup, frees the name and keeps the connection", async () => {
    const live = await liveDomain("main");
    expect((await webhook(live.domainId)).status).not.toBe(404);

    const result = await removeDomain(live, { confirmName: ` ${live.name.toUpperCase()} ` });
    expect(result).toEqual({ done: true, errorCode: null });

    const domain = await prisma.domain.findUniqueOrThrow({ where: { id: live.domainId } });
    expect(domain).toMatchObject({
      lifecycle: "DELETED",
      receivingConnectionId: null,
      sendingConnectionId: null,
      receivingEnabled: false,
      sendingEnabled: false,
      verified: false,
    });
    expect(domain.deletedAt).toBeInstanceOf(Date);
    // Deleted: a tombstone keeps its name for the history (no renaming).
    const accounts = await prisma.account.findMany({ where: { domainId: live.domainId } });
    expect(accounts).toHaveLength(2);
    expect(accounts.every((account) => !account.isActive && account.deletedAt)).toBe(true);
    expect(accounts.map((account) => account.emailAddress).sort()).toEqual([`hello@${live.name}`, `team@${live.name}`]);
    // Only what batmail made at the provider, then forgotten with its secret.
    expect(provider.removedWebhooks).toContain(`wh-main-${run}`);
    expect(provider.removedDomains).toContain(`rd-main-${run}`);
    expect(await prisma.domainProviderSetup.count({ where: { domainId: live.domainId } })).toBe(0);
    expect(await prisma.vaultItem.count({ where: { id: live.secret } })).toBe(0);
    const actions = (
      await prisma.auditEvent.findMany({ where: { targetId: { in: [live.domainId, ...accounts.map((a) => a.id)] } } })
    ).map((event) => event.action);
    expect(actions.filter((action) => action === "managed_address.delete")).toHaveLength(2);
    expect(actions).toContain("domain.delete");
    expect(actions).toContain("domain.provider_setup.cleanup");

    // Gone from the list; its webhook and its addresses are refused.
    expect((await listDomainControl(ctx)).map((view) => view.id)).not.toContain(live.domainId);
    expect((await webhook(live.domainId)).status).toBe(404);
    await expect(createManagedAddress(testContext(), { localpart: "new", domain: live.name })).rejects.toThrow();
    await expect(removeDomain(live)).rejects.toMatchObject({ code: "DOMAIN_NOT_FOUND" });

    // Connections are always kept.
    expect(
      await prisma.providerConnection.findUniqueOrThrow({ where: { id: live.connectionId } }),
    ).toMatchObject({ status: "ACTIVE" });

    // The same name can be added again, on a new Resend connection.
    const connectionId = await resendConnection("mainagain");
    const again = await createDomainControl(testContext(), {
      name: live.name,
      receiving: { provider: "resend", connectionId },
      sending: { provider: "resend", connectionId },
      webhookBaseUrl: null,
    });
    expect(again.id).not.toBe(live.domainId);
    expect(again.lifecycle).toBe("ACTIVE");
    expect(provider.created).toContain(live.name);
    // And its addresses, by the same names.
    await expect(createManagedAddress(testContext(), { localpart: "hello", domain: live.name })).resolves.toBeTruthy();
  });

  it("stays listed and keeps its connection and the name until every ticked provider is undone", async () => {
    const live = await liveDomain("stuck");
    provider.failRemoval = true;
    const result = await removeDomain(live);
    expect(result).toEqual({ done: false, errorCode: "DOMAIN_PROVIDER_TEMPORARILY_UNAVAILABLE" });

    // Deleted already: no live addresses, no webhook traffic.
    expect(await prisma.account.count({ where: { domainId: live.domainId, isActive: true } })).toBe(0);
    expect((await webhook(live.domainId)).status).toBe(404);
    // But listed as unfinished, and holding what it still needs.
    const view = (await listDomainControl(ctx)).find((item) => item.id === live.domainId);
    expect(view).toMatchObject({ lifecycle: "DELETED", cleanupPending: true });
    expect(await prisma.domainProviderSetup.count({ where: { domainId: live.domainId } })).toBe(1);
    await expect(removeProviderConnection(testContext(), live.connectionId)).rejects.toMatchObject({
      code: "CONNECTION_IN_USE",
    });
    await expect(
      createDomainControl(testContext(), {
        name: live.name,
        receiving: { provider: "resend", connectionId: live.connectionId },
        sending: null,
        webhookBaseUrl: null,
      }),
    ).rejects.toMatchObject({ code: "DOMAIN_CLEANUP_UNFINISHED" });

    provider.failRemoval = false;
    await expect(finishCleanup(live.domainId)).resolves.toEqual({ done: true, errorCode: null });
    expect((await listDomainControl(ctx)).map((item) => item.id)).not.toContain(live.domainId);
    expect(provider.removedDomains).toContain(`rd-stuck-${run}`);
  });

  it("leaves everything at the provider when nothing is ticked, and forgets the setup here", async () => {
    const live = await liveDomain("unticked");
    await expect(removeDomain(live, { keep: [`provider:${live.setupId}`] })).resolves.toEqual({ done: true, errorCode: null });
    expect(provider.removedWebhooks).not.toContain(`wh-unticked-${run}`);
    expect(provider.removedDomains).not.toContain(`rd-unticked-${run}`);
    expect(await prisma.domainProviderSetup.count({ where: { domainId: live.domainId } })).toBe(0);
    expect(await prisma.vaultItem.count({ where: { id: live.secret } })).toBe(0);
  });

  it("gives an adopted domain back as it was, and never offers to delete it", async () => {
    const adopted = await liveDomain("adopted", { ownership: "adopted" });
    const plan = await describeDomainLifecycle(testContext(), adopted.domainId);
    expect(plan.cleanup.map((option) => option.kind)).toEqual(["provider_setup"]);
    await expect(removeDomain(adopted)).resolves.toEqual({ done: true, errorCode: null });
    expect(provider.released).toContainEqual({ id: `rd-adopted-${run}`, sendingEnabled: true, receivingEnabled: false });
    expect(provider.removedDomains).not.toContain(`rd-adopted-${run}`);
    expect(provider.switchedOff).not.toContain(`rd-adopted-${run}`);
    // The webhook was ours.
    expect(provider.removedWebhooks).toContain(`wh-adopted-${run}`);
    expect(await prisma.domainProviderSetup.count({ where: { domainId: adopted.domainId } })).toBe(0);
  });

  it("leaves a domain of unknown history alone, ticked or not", async () => {
    const unknown = await liveDomain("unknown", { ownership: "unknown" });
    await removeDomain(unknown);
    const touched = [
      ...provider.removedDomains,
      ...provider.switchedOff,
      ...provider.released.map((item) => item.id),
      ...provider.configured.map((item) => item.id),
    ];
    expect(touched).not.toContain(`rd-unknown-${run}`);
    expect(provider.removedWebhooks).toContain(`wh-unknown-${run}`);
    expect(await prisma.domainProviderSetup.count({ where: { domainId: unknown.domainId } })).toBe(0);
  });

  it("resolves a legacy setup by name, leaving a found domain alone, forgetting a missing one", async () => {
    const found = await liveDomain("legacy", { legacy: true });
    provider.byName.set(found.name, `rd-found-${run}`);
    // Batmail can't tell who made it: it stays, ticked or not.
    await removeDomain(found);
    const touched = [...provider.removedDomains, ...provider.switchedOff, ...provider.released.map((item) => item.id)];
    expect(touched).not.toContain(`rd-found-${run}`);
    expect(await prisma.domainProviderSetup.count({ where: { domainId: found.domainId } })).toBe(0);

    const gone = await liveDomain("legacygone", { legacy: true });
    await expect(removeDomain(gone)).resolves.toEqual({ done: true, errorCode: null });
    expect(await prisma.domainProviderSetup.count({ where: { domainId: gone.domainId } })).toBe(0);
  });

  it("switches off its own routing by name where the id is the name, even when the lookup finds nothing", async () => {
    const live = await liveDomain("sesname", { legacy: true });
    provider.idIsName = true;
    try {
      await expect(removeDomain(live)).resolves.toEqual({ done: true, errorCode: null });
    } finally {
      provider.idIsName = false;
    }
    // Asked to switch off by the name, not skipped as "absent".
    expect(provider.removedDomains).toContain(live.name);
  });

  it("discards mail accepted before the delete, and accepts none after", async () => {
    const live = await liveDomain("accepted");
    const [hello, team] = live.accounts;
    const accepted = await recordWebhookReceipt(ctx, {
      domainId: live.domainId,
      connectionId: live.connectionId,
      provider: "resend",
      providerMessageId: `em-before-${run}`,
      providerEventId: `evt-before-${run}`,
      payloadHash: "b".repeat(64),
      correlationId: crypto.randomUUID(),
    });
    expect(accepted.status).toBe("queued");

    await removeDomain(live);

    // Too late: the domain is gone.
    await expect(
      recordWebhookReceipt(ctx, {
        domainId: live.domainId,
        connectionId: live.connectionId,
        provider: "resend",
        providerMessageId: `em-after-${run}`,
        providerEventId: `evt-after-${run}`,
        payloadHash: "c".repeat(64),
        correlationId: crypto.randomUUID(),
      }),
    ).resolves.toEqual({ status: "domain_removed" });

    // The worker runs after the delete: the mail was discarded with the
    // domain, so nothing is fetched or delivered.
    const receipt = await prisma.inboundReceipt.findFirstOrThrow({
      where: { domainId: live.domainId, providerEmailId: `em-before-${run}` },
    });
    expect(receipt.status).toBe("discarded");
    provider.raw.set(`em-before-${run}`, {
      to: [hello!.emailAddress, team!.emailAddress],
      bytes: buildRawEmail({
        from: "Ada <ada@example.net>",
        to: [hello!.emailAddress, team!.emailAddress],
        subject: "Sent just before",
        messageId: `<before-${run}@example.net>`,
        text: "Hello.",
      }),
    });
    const result = await ingestInboundEmail(ctx, {
      domainId: live.domainId,
      connectionId: live.connectionId,
      provider: "resend",
      providerMessageId: `em-before-${run}`,
      providerEventId: `evt-before-${run}`,
      payloadHash: "b".repeat(64),
      source: "webhook",
      notice: { providerMessageId: `em-before-${run}`, recipients: [] },
      receiving: receivingFor(),
      scanner: { scan: async () => ({ status: "CLEAN" as const, detailCode: null }) },
    });
    expect(result.status).not.toBe("imported");
    expect(await prisma.mailboxItem.count({ where: { accountId: { in: [hello!.id, team!.id] } } })).toBe(0);
    expect(await prisma.message.count({ where: { rfcMessageId: `<before-${run}@example.net>` } })).toBe(0);
  });

  it("accepts no notice across a delete", async () => {
    const live = await liveDomain("racereceipt");
    const late = await removedWhileWaiting(live, () =>
      recordWebhookReceipt(ctx, {
        domainId: live.domainId,
        connectionId: live.connectionId,
        provider: "resend",
        providerMessageId: `em-race-${run}`,
        providerEventId: `evt-race-${run}`,
        payloadHash: "d".repeat(64),
        correlationId: crypto.randomUUID(),
      }),
    );
    expect(late).toEqual({ status: "domain_removed" });
    expect(await prisma.inboundReceipt.count({ where: { domainId: live.domainId } })).toBe(0);
  });

  it("adds no address across a delete", async () => {
    const live = await liveDomain("raceaddress");
    await expect(
      removedWhileWaiting(live, () => createManagedAddress(testContext(), { localpart: "late", domain: live.name })),
    ).rejects.toThrow();
    expect(await prisma.account.count({ where: { domainId: live.domainId, emailAddress: { startsWith: "late@" } } })).toBe(0);
  });

  it("writes nothing onto a domain deleted while it was being checked, and cleans up after", async () => {
    const live = await liveDomain("raceverify");
    const before = await prisma.domainProviderSetup.findUniqueOrThrow({ where: { id: live.setupId } });
    let removal: unknown = null;
    provider.duringConfigure = async () => {
      removal = await removeDomain(live);
    };
    await expect(verifyDomainControl(testContext(), live.domainId)).rejects.toMatchObject({ code: "DOMAIN_NOT_FOUND" });
    // The check was still running: the cleanup waits rather than running under it.
    expect(removal).toEqual({ done: false, errorCode: "DOMAIN_CLEANUP_BUSY" });
    const after = await prisma.domainProviderSetup.findUniqueOrThrow({ where: { id: live.setupId } });
    expect(after.verificationCheckedAt).toEqual(before.verificationCheckedAt);
    expect(after.providerState).toMatchObject({ removing: true });
    // The check doesn't switch anything off itself (a re-added domain could share the id).
    expect(provider.switchedOff).not.toContain(`rd-raceverify-${run}`);
    await expect(finishCleanup(live.domainId)).resolves.toEqual({ done: true, errorCode: null });
    expect(provider.removedDomains).toContain(`rd-raceverify-${run}`);
  });

  it("puts an adopted provider domain back when a switch loses to a delete", async () => {
    // A setup without the provider's id takes the find-or-adopt path.
    const live = await liveDomain("raceswitch", { legacy: true });
    provider.byName.set(live.name, `rd-existing-${run}`);
    provider.foundWith = { sendingEnabled: false, receivingEnabled: false };
    let removal: unknown = null;
    provider.duringConfigure = async () => {
      removal = await removeDomain(live);
    };
    try {
      await expect(
        changeDomainProviders(testContext(), live.domainId, {
          receiving: { provider: "resend", connectionId: live.connectionId },
          sending: null,
          webhookBaseUrl: null,
        }),
      ).rejects.toMatchObject({ code: "DOMAIN_NOT_FOUND" });
    } finally {
      provider.foundWith = { sendingEnabled: true, receivingEnabled: true };
    }
    expect(removal).toEqual({ done: false, errorCode: "DOMAIN_CLEANUP_BUSY" });
    // Switched on for the switch, then given back as it was.
    const calls = provider.configured.filter((item) => item.id === `rd-existing-${run}`);
    expect(calls[0]).toMatchObject({ receivingEnabled: true });
    expect(calls.at(-1)).toEqual({ id: `rd-existing-${run}`, sendingEnabled: false, receivingEnabled: false });
    // Nothing of the switch was stored.
    expect((await prisma.domainProviderSetup.findUniqueOrThrow({ where: { id: live.setupId } })).providerDomainId).toBeNull();
    await expect(finishCleanup(live.domainId)).resolves.toEqual({ done: true, errorCode: null });
  });

  it("keeps the cleanup unfinished and the name reserved while a timed-out call still runs", async () => {
    const live = await liveDomain("slow");
    let release = () => {};
    provider.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const timings = { ...lifecycleTimings };
    lifecycleTimings.callMs = 50;
    lifecycleTimings.settleMs = 50;
    try {
      const first = await removeDomain(live);
      expect(first).toMatchObject({ done: false });
      // The call is still running: neither a retry nor a re-add may go ahead.
      await expect(finishCleanup(live.domainId)).rejects.toMatchObject({ code: "DOMAIN_CLEANUP_BUSY" });
      await expect(
        createDomainControl(testContext(), {
          name: live.name,
          receiving: { provider: "resend", connectionId: live.connectionId },
          sending: null,
          webhookBaseUrl: null,
        }),
      ).rejects.toMatchObject({ code: "DOMAIN_CLEANUP_UNFINISHED" });
      provider.gate = null;
      release();
      await sleep(20);
      await expect(finishCleanup(live.domainId)).resolves.toEqual({ done: true, errorCode: null });
    } finally {
      provider.gate = null;
      release();
      Object.assign(lifecycleTimings, timings);
    }
  });

  it("runs one cleanup at a time, and holds the name until done", async () => {
    const live = await liveDomain("busy");
    let release = () => {};
    provider.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    provider.atGate = false;
    const removing = removeDomain(live);
    for (let i = 0; i < 500 && !provider.atGate; i += 1) await sleep(10);
    expect(provider.atGate).toBe(true);

    await expect(finishCleanup(live.domainId)).rejects.toMatchObject({
      code: "DOMAIN_CLEANUP_BUSY",
      status: 409,
    });
    await expect(
      createDomainControl(testContext(), {
        name: live.name,
        receiving: { provider: "resend", connectionId: live.connectionId },
        sending: null,
        webhookBaseUrl: null,
      }),
    ).rejects.toMatchObject({ code: "DOMAIN_CLEANUP_UNFINISHED" });

    provider.gate = null;
    release();
    await expect(removing).resolves.toEqual({ done: true, errorCode: null });
    expect(provider.removedDomains).toContain(`rd-busy-${run}`);
  });
});
