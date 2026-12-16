/**
 * a domain is archived, deleted and restored.
 *
 * Archiving stops the domain at once (no new mail, unsent sends cancelled
 * and kept as history), keeps its mail as read-only history and frees its
 * names; deleting purges its content; restoring takes the names back,
 * reuses what it had at a provider and never collects mail the provider
 * received while it was archived. Nothing outside batmail changes unless
 * the owner ticks it, and never while another domain of the name is in
 * use. Runs on the throwaway loopback Postgres of the guarded migration
 * validation; the provider and storage are in memory.
 */
import crypto from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { ProviderDomainSnapshot } from "@/platform/email-providers/mail-provider";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

type FakeDomain = { name: string; sendingEnabled: boolean; receivingEnabled: boolean };

const provider = vi.hoisted(() => ({
  domains: new Map<string, FakeDomain>(),
  deletedDomains: [] as string[],
  released: [] as string[],
  removedWebhooks: [] as string[],
  createdWebhooks: [] as string[],
  raw: new Map<string, { bytes: Uint8Array; to: string[]; receivedAt: Date }>(),
  failCreate: false,
  failWebhookRemove: false,
  acknowledged: [] as string[],
}));

const objects = vi.hoisted(() => new Map<string, Uint8Array>());

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `lifecycle-${bucket}`,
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

// Webhooks point at a public base, so restoring makes them again.
vi.mock("@/platform/config/web-environment", () => ({
  getWebEnvironment: () => ({ webhookBaseUrl: "https://hooks.lifecycle.example" }),
}));

vi.mock("@/platform/email-providers/registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/email-providers/registry")>();
  const { MailProviderError } = await import("@/platform/email-providers/mail-provider");
  const snapshot = (id: string): ProviderDomainSnapshot => {
    const domain = provider.domains.get(id);
    if (!domain) throw new MailProviderError("PROVIDER_NOT_FOUND", false, "INVALID_INPUT");
    return {
      provider: "resend",
      id,
      name: domain.name,
      region: "us-east-1",
      verificationStatus: "VERIFIED",
      sendingEnabled: domain.sendingEnabled,
      receivingEnabled: domain.receivingEnabled,
      records: [],
    };
  };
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
          noticePerRecipient: false,
          async fetchRaw(notice: { providerMessageId: string }) {
            const email = provider.raw.get(notice.providerMessageId)!;
            return {
              providerMessageId: notice.providerMessageId,
              bytes: email.bytes,
              receivedAt: email.receivedAt,
              envelopeRecipients: email.to,
              verdict: null,
            };
          },
          async acknowledge(notice: { providerMessageId: string }) {
            provider.acknowledged.push(notice.providerMessageId);
          },
          async listRecent() {
            return { notices: [] };
          },
        },
        domainSetup: {
          name: "resend",
          removeDeletesDomain: true,
          async findDomainByName(domainName: string) {
            for (const [id, domain] of provider.domains) if (domain.name === domainName) return snapshot(id);
            return null;
          },
          async getDomain(id: string) {
            return snapshot(id);
          },
          async createDomain(domainName: string, input: { receivingEnabled: boolean; sendingEnabled: boolean }) {
            if (provider.failCreate) throw new MailProviderError("PROVIDER_UNAVAILABLE", true, "TEMPORARY");
            const id = `rd-${crypto.randomUUID()}`;
            provider.domains.set(id, { name: domainName, ...input });
            return snapshot(id);
          },
          async configureDomainCapabilities(id: string, input: { receivingEnabled: boolean; sendingEnabled: boolean }) {
            const domain = provider.domains.get(id);
            if (domain) Object.assign(domain, input);
            return snapshot(id);
          },
          async verifyDomain(id: string) {
            return snapshot(id);
          },
          async getWebhook(id: string) {
            return { provider: "resend", id, endpoint: "https://hooks.lifecycle.example", status: "ENABLED", events: [] };
          },
          async findWebhookByEndpoint() {
            return null;
          },
          async configureWebhook(input: { providerWebhookId?: string | null; endpoint: string }) {
            const id = input.providerWebhookId ?? `wh-${crypto.randomUUID()}`;
            if (!input.providerWebhookId) provider.createdWebhooks.push(id);
            return {
              provider: "resend",
              id,
              endpoint: input.endpoint,
              status: "ENABLED",
              events: ["email.received"],
              signingSecret: `whsec_${crypto.randomBytes(8).toString("hex")}`,
            };
          },
          async removeWebhook(id: string) {
            if (provider.failWebhookRemove) throw new MailProviderError("PROVIDER_UNAVAILABLE", true, "TEMPORARY");
            provider.removedWebhooks.push(id);
          },
          async removeDomain(id: string) {
            provider.deletedDomains.push(id);
            provider.domains.delete(id);
          },
          async deleteProviderDomain(id: string) {
            provider.deletedDomains.push(id);
            provider.domains.delete(id);
          },
          async releaseDomain(id: string) {
            provider.released.push(id);
          },
        },
      };
    },
  };
});

import { prisma } from "@/platform/db/prisma";
import {
  createDomainControl,
  listDomainControl,
} from "@/modules/domains/infrastructure/domain-control";
import {
  archiveDomain,
  cancelRestore,
  deleteDomain,
  describeDomainLifecycle,
  finishArchive,
  finishDomainCleanup,
  restoreDomain,
} from "@/modules/domains/infrastructure/domain-lifecycle";
import {
  adapterFor,
  credentialPurposeFor,
  webhookSecretPurposeFor,
} from "@/platform/email-providers/registry";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { recordWebhookReceipt } from "@/modules/inbound/infrastructure/inbound-receipts";
import { ingestInboundEmail } from "@/modules/inbound/infrastructure/inbound-pipeline";
import { purgeMessageStorage } from "@/modules/mail-storage/infrastructure/purge-message-storage";
import { readNoticeQueues } from "@/modules/inbound/infrastructure/notice-queue";
import { catchUpReceivedMail } from "@/modules/inbound/infrastructure/catch-up";
import type { InboundNotice, QueuedNotice, ReceivingProvider } from "@/platform/email-providers/capabilities";
import {
  bulkMailboxAction,
  getMailboxMessage,
  getMailboxSummary,
  listMailbox,
  requestPermanentPurge,
  trashMailboxItem,
} from "@/modules/mailbox/infrastructure/mailbox-service";
import { createDraft } from "@/modules/drafts/infrastructure/draft-service";
import { deliverAttempt } from "@/modules/outbound/infrastructure/deliver-attempt";
import { buildRawEmail } from "../providers/support/mime";
import { testContext } from "../support/context";

const ctx = testContext();

describe("archiving, deleting and restoring a domain", () => {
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

  /** A domain in use that batmail created at Resend, with its webhook and addresses. */
  async function liveDomain(
    label: string,
    options: { locals?: string[]; ownership?: Record<string, unknown> } = {},
  ) {
    const name = `${label}.${run}.lifecycle.example`;
    const connectionId = await resendConnection(label);
    const providerDomainId = `rd-${label}-${run}`;
    provider.domains.set(providerDomainId, { name, sendingEnabled: true, receivingEnabled: true });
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
        providerDomainId,
        providerState: (options.ownership ?? { createdHere: true }) as object,
        webhookId: `wh-${label}-${run}`,
        webhookSecretVaultItemId: secret,
        verificationStatus: "VERIFIED",
        receivingEnabled: true,
        sendingEnabled: true,
      },
    });
    await prisma.domainDnsRecord.create({
      data: {
        domainId: domain.id,
        setupId: setup.id,
        providerRecord: "dkim",
        type: "TXT",
        name: `resend._domainkey.${name}`,
        value: "p=key",
        checkedAt: new Date(),
      },
    });
    const accounts = await Promise.all(
      (options.locals ?? ["hello"]).map((local) =>
        prisma.account.create({ data: { domainId: domain.id, emailAddress: `${local}@${name}` } }),
      ),
    );
    return { name, domainId: domain.id, connectionId, setupId: setup.id, providerDomainId, accounts };
  }

  function notice(id: string, occurredAt?: Date) {
    return {
      provider: "resend" as const,
      providerMessageId: id,
      providerEventId: `evt-${id}`,
      payloadHash: crypto.createHash("sha256").update(id).digest("hex"),
      correlationId: crypto.randomUUID(),
      ...(occurredAt ? { occurredAt } : {}),
    };
  }

  /** Delivers one email through a domain's own receiving path. */
  async function deliver(
    live: { domainId: string; connectionId: string },
    email: { id: string; to: string[]; subject: string; receivedAt?: Date; occurredAt?: Date; accept?: boolean },
  ) {
    provider.raw.set(email.id, {
      to: email.to,
      receivedAt: email.receivedAt ?? new Date(),
      bytes: buildRawEmail({
        from: "Ada <ada@example.net>",
        to: email.to,
        subject: email.subject,
        messageId: `<${email.id}@example.net>`,
        text: "Hello.",
      }),
    });
    if (email.accept !== false) {
      const { occurredAt: _ignored, ...base } = notice(email.id, email.occurredAt);
      void _ignored;
      await recordWebhookReceipt(ctx, { ...base, domainId: live.domainId, connectionId: live.connectionId });
    }
    return ingestInboundEmail(ctx, {
      domainId: live.domainId,
      connectionId: live.connectionId,
      provider: "resend",
      providerMessageId: email.id,
      providerEventId: `evt-${email.id}`,
      payloadHash: crypto.createHash("sha256").update(email.id).digest("hex"),
      source: "webhook",
      notice: { providerMessageId: email.id, recipients: [], ...(email.occurredAt ? { occurredAt: email.occurredAt } : {}) },
      receiving: adapterFor("resend", "re_test_key").receiving!,
      scanner: { scan: async () => ({ status: "CLEAN" as const, detailCode: null }) },
    });
  }

  async function outbound(live: { accounts: Array<{ id: string; emailAddress: string }>; connectionId: string; name: string }, status: "QUEUED" | "SENDING" | "UNKNOWN_REQUIRES_REVIEW") {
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
    return prisma.deliveryAttempt.create({
      data: {
        messageId: message.id,
        attemptNumber: 1,
        status,
        provider: "resend",
        connectionId: live.connectionId,
        providerIdempotencyKey: crypto.randomUUID(),
        requestHash: "a".repeat(64),
        ...(status === "QUEUED" ? {} : { startedAt: new Date() }),
      },
    });
  }

  async function plan(domainId: string) {
    return describeDomainLifecycle(testContext(), domainId);
  }

  async function archive(domainId: string, cleanup: string[] = []) {
    const current = await plan(domainId);
    return archiveDomain(testContext(), domainId, { cleanup, planHash: current.planHash });
  }

  async function remove(domainId: string, name: string, cleanup: string[] = []) {
    const current = await plan(domainId);
    return deleteDomain(testContext(), domainId, { confirmName: name, cleanup, planHash: current.planHash });
  }

  const resend = { receiving: { provider: "resend" as const }, sending: { provider: "resend" as const } };
  const pick = (connectionId: string) => ({
    receiving: { provider: "resend" as const, connectionId },
    sending: { provider: "resend" as const, connectionId },
  });
  const domainRow = (id: string) => prisma.domain.findUniqueOrThrow({ where: { id } });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it("archives at once: nothing outside changes unless ticked, the names are free, the mail is kept", async () => {
    const live = await liveDomain("archive");
    const delivered = await deliver(live, { id: `em-a-${run}`, to: [live.accounts[0]!.emailAddress], subject: "Kept" });
    expect(delivered.status).toBe("imported");
    const before = await plan(live.domainId);
    // Every cleanup offered starts unticked; the provider's domain only because batmail made it.
    expect(before.cleanup.map((option) => option.kind)).toEqual(["provider_setup", "provider_domain"]);
    expect(before.cleanupBlocked).toBeNull();
    expect(before.dnsRecords).toHaveLength(1);

    await expect(archive(live.domainId)).resolves.toMatchObject({ lifecycle: "ARCHIVED", cleanup: { pending: false } });
    const domain = await domainRow(live.domainId);
    expect(domain).toMatchObject({ lifecycle: "ARCHIVED", receivingConnectionId: null, sendingEnabled: false });
    expect(domain.archivedAt).not.toBeNull();
    // Outside: nothing touched; the setup and its DNS rows are kept for restoring.
    expect(provider.removedWebhooks).not.toContain(`wh-archive-${run}`);
    expect(provider.deletedDomains).not.toContain(live.providerDomainId);
    const setup = await prisma.domainProviderSetup.findUniqueOrThrow({ where: { id: live.setupId } });
    expect(setup.archivedAt).not.toBeNull();
    expect(setup.webhookId).toBe(`wh-archive-${run}`);
    expect(await prisma.domainDnsRecord.count({ where: { domainId: live.domainId } })).toBe(1);
    // The address is archived, its name kept and freed; the mail stays.
    const account = await prisma.account.findUniqueOrThrow({ where: { id: live.accounts[0]!.id } });
    expect(account).toMatchObject({ emailAddress: `hello@${live.name}`, isActive: false, deletedAt: null });
    expect(account.archivedAt).not.toBeNull();
    expect(await prisma.mailboxItem.count({ where: { accountId: account.id, purgedAt: null } })).toBe(1);
  });

  it("accepts no new mail for an archive, and counts none of it as active", async () => {
    const live = await liveDomain("noaccept");
    await archive(live.domainId);
    await expect(
      recordWebhookReceipt(ctx, { ...notice(`em-late-${run}`), domainId: live.domainId, connectionId: live.connectionId }),
    ).resolves.toEqual({ status: "domain_removed" });
    expect(await prisma.inboundReceipt.count({ where: { domainId: live.domainId } })).toBe(0);
  });

  it("cancels sends a provider hasn't accepted, keeps them as history and never resumes them", async () => {
    const live = await liveDomain("sends");
    const queued = await outbound(live, "QUEUED");
    const sending = await outbound(live, "SENDING");
    const review = await outbound(live, "UNKNOWN_REQUIRES_REVIEW");
    expect((await plan(live.domainId)).inside.pendingSends).toBe(3);
    await archive(live.domainId);
    const after = await prisma.deliveryAttempt.findMany({
      where: { id: { in: [queued.id, sending.id, review.id] } },
      orderBy: { createdAt: "asc" },
      select: { id: true, status: true, lastErrorCode: true },
    });
    expect(Object.fromEntries(after.map((row) => [row.id, [row.status, row.lastErrorCode]]))).toEqual({
      [queued.id]: ["CANCELLED", "DOMAIN_ARCHIVED"],
      [sending.id]: ["CANCELLED", "DOMAIN_ARCHIVED_OUTCOME_UNKNOWN"],
      [review.id]: ["CANCELLED", "DOMAIN_ARCHIVED_REVIEW"],
    });
    // Restored later, a cancelled send still never goes.
    const send = vi.fn();
    await expect(
      deliverAttempt(ctx, {
        deliveryAttemptId: queued.id,
        sending: { provider: "resend", idempotencyWindowMs: 86_400_000, send, lookUp: vi.fn() },
      }),
    ).rejects.toMatchObject({ code: "DELIVERY_ATTEMPT_ENDED" });
    expect(send).not.toHaveBeenCalled();
  });

  it("checks the domain when each send starts: an attempt left queued on an archive is cancelled, not sent", async () => {
    const live = await liveDomain("guard");
    await archive(live.domainId);
    // As if a reservation slipped in: the guard still stops it.
    const late = await outbound(live, "QUEUED");
    const send = vi.fn();
    await expect(
      deliverAttempt(ctx, {
        deliveryAttemptId: late.id,
        sending: { provider: "resend", idempotencyWindowMs: 86_400_000, send, lookUp: vi.fn() },
      }),
    ).rejects.toMatchObject({ code: "DELIVERY_ATTEMPT_ENDED" });
    expect(send).not.toHaveBeenCalled();
    expect(await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: late.id } })).toMatchObject({
      status: "CANCELLED",
      lastErrorCode: "DOMAIN_NOT_ACTIVE",
    });
  });

  it("keeps an archived mailbox strictly read-only through every API", async () => {
    const live = await liveDomain("readonly");
    await deliver(live, { id: `em-ro-${run}`, to: [live.accounts[0]!.emailAddress], subject: "Read only" });
    const item = await prisma.mailboxItem.findFirstOrThrow({ where: { accountId: live.accounts[0]!.id } });
    await archive(live.domainId);
    const target = { messageId: item.messageId, accountId: item.accountId, actor: testContext().actor, correlationId: crypto.randomUUID() };

    // Opening it never marks it read.
    const opened = await getMailboxMessage(ctx, { ...target, markRead: true });
    expect(opened.readOnly).toBe(true);
    expect((await prisma.mailboxItem.findUniqueOrThrow({ where: { id: item.id } })).isRead).toBe(false);
    await expect(trashMailboxItem(ctx, target)).rejects.toMatchObject({ code: "MAILBOX_READ_ONLY" });
    await expect(requestPermanentPurge(ctx, target)).rejects.toMatchObject({ code: "MAILBOX_READ_ONLY" });
    for (const action of ["trash", "markRead", "addLabel"] as const) {
      await expect(
        bulkMailboxAction(ctx, { ...target, targets: [{ messageId: item.messageId, accountId: item.accountId }], action, label: "x" }),
      ).rejects.toMatchObject({ code: "MAILBOX_READ_ONLY" });
    }
    expect(await prisma.mailboxItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({
      folder: "INBOX",
      isRead: false,
      labels: [],
      purgedAt: null,
    });
    // No draft is written from it.
    await expect(createDraft(ctx, { accountId: item.accountId })).rejects.toMatchObject({ code: "DRAFT_NOT_FOUND" });
    // It is left out of the mailboxes in use and their counts, and browsable on its own.
    const active = await listMailbox(ctx, { limit: 100 });
    expect(active.data.some((row) => row.id === item.messageId)).toBe(false);
    const archived = await listMailbox(ctx, { limit: 100, scope: "archived" });
    expect(archived.data.find((row) => row.id === item.messageId)).toMatchObject({ readOnly: true });
    const byDomain = await listMailbox(ctx, { limit: 100, domainId: live.domainId });
    expect(byDomain.data.map((row) => row.id)).toContain(item.messageId);
    const summary = await getMailboxSummary(ctx);
    expect(summary.unreadByAccount[item.accountId]).toBeUndefined();
  });

  it("waits for mail it already accepted, then archives; or discards it when the owner says so", async () => {
    const live = await liveDomain("waits");
    const first = `em-w1-${run}`;
    const second = `em-w2-${run}`;
    for (const id of [first, second]) {
      provider.raw.set(id, {
        to: [live.accounts[0]!.emailAddress],
        receivedAt: new Date(),
        bytes: buildRawEmail({ from: "a@example.net", to: [live.accounts[0]!.emailAddress], subject: id, messageId: `<${id}@x>`, text: "x" }),
      });
      await recordWebhookReceipt(ctx, { ...notice(id), domainId: live.domainId, connectionId: live.connectionId });
    }
    await expect(archive(live.domainId)).resolves.toMatchObject({ lifecycle: "ARCHIVING", openReceipts: 2 });
    // Still archiving: the accepted mail is delivered.
    await expect(deliver(live, { id: first, to: [live.accounts[0]!.emailAddress], subject: first, accept: false })).resolves.toMatchObject({ status: "imported" });
    await expect(finishArchive(testContext(), live.domainId, {})).resolves.toMatchObject({ lifecycle: "ARCHIVING", openReceipts: 1 });
    expect((await listDomainControl(ctx)).find((row) => row.id === live.domainId)).toMatchObject({ lifecycle: "ARCHIVING", openReceipts: 1 });
    // The owner discards the last one, seeing the count.
    await expect(finishArchive(testContext(), live.domainId, { discardReceipts: true })).resolves.toMatchObject({ lifecycle: "ARCHIVED" });
    expect(await prisma.inboundReceipt.findFirstOrThrow({ where: { domainId: live.domainId, providerEmailId: second } })).toMatchObject({
      status: "discarded",
      lastErrorCode: "DISCARDED_BY_OWNER",
    });
  });

  it("restores using what it had, without its old webhook, and never collects archived-period mail", async () => {
    const live = await liveDomain("restore");
    await deliver(live, { id: `em-rs0-${run}`, to: [live.accounts[0]!.emailAddress], subject: "Before" });
    await archive(live.domainId);
    const archivedAt = (await domainRow(live.domainId)).archivedAt!;
    const oldSecret = (await prisma.domainProviderSetup.findUniqueOrThrow({ where: { id: live.setupId } })).webhookSecretVaultItemId;

    await expect(restoreDomain(testContext(), live.domainId, pick(live.connectionId))).resolves.toEqual({ lifecycle: "ACTIVE", errorCode: null });
    const domain = await domainRow(live.domainId);
    expect(domain).toMatchObject({ lifecycle: "ACTIVE", archivedAt: null, restoreStartedAt: null });
    expect(domain.receivingSince!.getTime()).toBeGreaterThan(archivedAt.getTime());
    const setup = await prisma.domainProviderSetup.findUniqueOrThrow({ where: { id: live.setupId } });
    // The same provider domain, its ownership kept; the old webhook and its secret gone.
    // Resend's mail is fetched, so no new one is made.
    expect(setup).toMatchObject({ archivedAt: null, providerDomainId: live.providerDomainId });
    expect((setup.providerState as { createdHere?: boolean }).createdHere).toBe(true);
    expect(provider.removedWebhooks).toContain(`wh-restore-${run}`);
    expect(setup).toMatchObject({ webhookId: null, webhookSecretVaultItemId: null });
    expect(await prisma.vaultItem.count({ where: { id: oldSecret! } })).toBe(0);
    // The addresses are in use again, with their mail.
    expect(await prisma.account.findUniqueOrThrow({ where: { id: live.accounts[0]!.id } })).toMatchObject({ isActive: true, archivedAt: null });
    expect(await prisma.job.count({ where: { type: "mail.catch_up_domain", payload: { path: ["domainId"], equals: live.domainId } } })).toBe(1);

    // Mail the provider received while it was archived never comes in:
    // judged by the notice's time, or by the provider's own receive time.
    const during = new Date(domain.receivingSince!.getTime() - 60_000);
    await expect(
      deliver(live, { id: `em-rs1-${run}`, to: [live.accounts[0]!.emailAddress], subject: "During", occurredAt: during }),
    ).resolves.toEqual({ status: "discarded" });
    await expect(
      deliver(live, { id: `em-rs2-${run}`, to: [live.accounts[0]!.emailAddress], subject: "During", receivedAt: during }),
    ).resolves.toEqual({ status: "discarded" });
    expect(provider.acknowledged).toEqual(expect.arrayContaining([`em-rs1-${run}`, `em-rs2-${run}`]));
    expect(
      await prisma.inboundReceipt.findFirstOrThrow({ where: { providerEmailId: `em-rs1-${run}` } }),
    ).toMatchObject({ status: "discarded", lastErrorCode: "RECEIVED_BEFORE_BOUNDARY" });
    // New mail comes in.
    await expect(
      deliver(live, { id: `em-rs3-${run}`, to: [live.accounts[0]!.emailAddress], subject: "After" }),
    ).resolves.toMatchObject({ status: "imported" });
    expect(await prisma.mailboxItem.count({ where: { accountId: live.accounts[0]!.id, purgedAt: null } })).toBe(2);
  });

  it("makes again at the provider what was removed outside while it was archived", async () => {
    const live = await liveDomain("rebuild");
    await archive(live.domainId);
    provider.domains.delete(live.providerDomainId);
    await expect(restoreDomain(testContext(), live.domainId, pick(live.connectionId))).resolves.toMatchObject({ lifecycle: "ACTIVE" });
    const setup = await prisma.domainProviderSetup.findUniqueOrThrow({ where: { id: live.setupId } });
    expect(setup.providerDomainId).not.toBe(live.providerDomainId);
    expect(provider.domains.has(setup.providerDomainId!)).toBe(true);
    expect((setup.providerState as { createdHere?: boolean }).createdHere).toBe(true);
  });

  it("keeps a failed restore being restored, retries it, cancels it, and gives the names back", async () => {
    const live = await liveDomain("retry");
    await archive(live.domainId);
    provider.domains.delete(live.providerDomainId);
    provider.failCreate = true;
    try {
      await expect(restoreDomain(testContext(), live.domainId, pick(live.connectionId))).resolves.toEqual({
        lifecycle: "RESTORING",
        errorCode: "DOMAIN_PROVIDER_TEMPORARILY_UNAVAILABLE",
      });
    } finally {
      provider.failCreate = false;
    }
    expect((await domainRow(live.domainId)).lifecycle).toBe("RESTORING");
    // The name is held while restoring: adding it again is refused.
    await expect(createDomainControl(testContext(), { name: live.name, ...resend, fresh: true, webhookBaseUrl: null })).rejects.toMatchObject({
      code: "DOMAIN_ALREADY_EXISTS",
    });
    // Cancelled: archived again as it was, names free.
    await cancelRestore(testContext(), live.domainId);
    expect(await domainRow(live.domainId)).toMatchObject({ lifecycle: "ARCHIVED", restoreStartedAt: null });
    expect((await prisma.account.findUniqueOrThrow({ where: { id: live.accounts[0]!.id } })).archivedAt).not.toBeNull();
    // Retried later, it completes.
    await expect(restoreDomain(testContext(), live.domainId, pick(live.connectionId))).resolves.toMatchObject({ lifecycle: "ACTIVE" });
  });

  it("gives back a name a restore held for over a day", async () => {
    const live = await liveDomain("stale");
    await archive(live.domainId);
    provider.failCreate = true;
    provider.domains.delete(live.providerDomainId);
    try {
      await restoreDomain(testContext(), live.domainId, pick(live.connectionId));
    } finally {
      provider.failCreate = false;
    }
    await prisma.domain.update({ where: { id: live.domainId }, data: { restoreStartedAt: new Date(Date.now() - 25 * 60 * 60 * 1000) } });
    const connection = await resendConnection("stale-new");
    const created = await createDomainControl(testContext(), { name: live.name, ...pick(connection), fresh: true, webhookBaseUrl: null });
    expect(created.lifecycle).toBe("ACTIVE");
    expect((await domainRow(live.domainId)).lifecycle).toBe("ARCHIVED");
  });

  it("offers an archive before starting afresh, and supersedes the archive's setup when started afresh", async () => {
    const live = await liveDomain("afresh");
    await archive(live.domainId);
    const connection = await resendConnection("afresh-new");
    await expect(createDomainControl(testContext(), { name: live.name, ...pick(connection), webhookBaseUrl: null })).rejects.toMatchObject({
      code: "DOMAIN_ARCHIVE_EXISTS",
    });
    const fresh = await createDomainControl(testContext(), { name: live.name, ...pick(connection), fresh: true, webhookBaseUrl: null });
    expect(fresh.lifecycle).toBe("ACTIVE");
    expect((await domainRow(fresh.id)).receivingSince).not.toBeNull();
    // The old archive's setup is superseded: never cleaned up at the provider.
    const old = await prisma.domainProviderSetup.findUniqueOrThrow({ where: { id: live.setupId } });
    expect((old.providerState as { superseded?: boolean }).superseded).toBe(true);
    // While the new one is in use, the archive offers no cleanup outside, and can't be restored.
    expect(await plan(live.domainId)).toMatchObject({ cleanup: [], cleanupBlocked: "DOMAIN_NAME_IN_USE" });
    await expect(restoreDomain(testContext(), live.domainId, pick(live.connectionId))).rejects.toMatchObject({ code: "DOMAIN_NAME_IN_USE" });
    // The same address on both: the archive keeps its own, history intact.
    await prisma.account.create({ data: { domainId: fresh.id, emailAddress: `hello@${live.name}` } });
    expect(await prisma.account.count({ where: { emailAddress: `hello@${live.name}` } })).toBe(2);
  });

  it("deletes an old archive while a newer domain of the name is in use, touching nothing of the newer one", async () => {
    const live = await liveDomain("oldarchive");
    await deliver(live, { id: `em-o1-${run}`, to: [live.accounts[0]!.emailAddress], subject: "Old" });
    await archive(live.domainId);
    const connection = await resendConnection("oldarchive-new");
    const fresh = await createDomainControl(testContext(), { name: live.name, ...pick(connection), fresh: true, webhookBaseUrl: null });
    const newAccount = await prisma.account.create({ data: { domainId: fresh.id, emailAddress: `hello@${live.name}` } });
    const freshLive = { domainId: fresh.id, connectionId: connection };
    await deliver(freshLive, { id: `em-o2-${run}`, to: [newAccount.emailAddress], subject: "New" });
    const deletedBefore = provider.deletedDomains.length;
    const removedBefore = provider.removedWebhooks.length;

    await expect(remove(live.domainId, live.name)).resolves.toMatchObject({ lifecycle: "DELETED" });
    expect(provider.deletedDomains.length).toBe(deletedBefore);
    expect(provider.removedWebhooks.length).toBe(removedBefore);
    expect(await prisma.mailboxItem.count({ where: { accountId: newAccount.id, purgedAt: null } })).toBe(1);
    expect(await domainRow(fresh.id)).toMatchObject({ lifecycle: "ACTIVE" });
    // The old address is a tombstone that keeps its name; no `.invalid` renaming.
    expect(await prisma.account.findUniqueOrThrow({ where: { id: live.accounts[0]!.id } })).toMatchObject({
      emailAddress: `hello@${live.name}`,
      isActive: false,
    });
  });

  it("deletes everything of the domain inside batmail; shared content stays while any address holds it; listed until purged", async () => {
    const live = await liveDomain("delete", { locals: ["one"] });
    const other = await liveDomain("deleteother", { locals: ["two"] });
    // One email to both domains' addresses: shared content.
    const shared = `em-d1-${run}`;
    await deliver(live, { id: shared, to: [live.accounts[0]!.emailAddress, other.accounts[0]!.emailAddress], subject: "Shared" });
    await prisma.mailboxItem.updateMany({ where: { accountId: other.accounts[0]!.id }, data: {} });
    const sharedMessage = await prisma.mailboxItem.findFirstOrThrow({ where: { accountId: live.accounts[0]!.id } });
    // The other domain is archived: its copy still protects the shared content.
    await prisma.mailboxItem.create({
      data: { accountId: other.accounts[0]!.id, messageId: sharedMessage.messageId, folder: "INBOX" },
    }).catch(() => undefined);
    await archive(other.domainId);
    const own = `em-d2-${run}`;
    await deliver(live, { id: own, to: [live.accounts[0]!.emailAddress], subject: "Own" });
    const ownMessage = await prisma.message.findFirstOrThrow({ where: { subject: "Own", mailboxItems: { some: { accountId: live.accounts[0]!.id } } } });

    await expect(deleteDomain(testContext(), live.domainId, { confirmName: "wrong", planHash: (await plan(live.domainId)).planHash })).rejects.toMatchObject({
      code: "DOMAIN_DELETE_CONFIRMATION",
    });
    await expect(remove(live.domainId, live.name)).resolves.toMatchObject({ lifecycle: "DELETED" });
    expect(await prisma.mailboxItem.count({ where: { accountId: live.accounts[0]!.id, purgedAt: null } })).toBe(0);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: ownMessage.id } })).status).toBe("PURGE_PENDING");
    expect((await prisma.message.findUniqueOrThrow({ where: { id: sharedMessage.messageId } })).status).toBe("READY");
    // Not complete while the purge is pending: listed as deleting.
    expect((await listDomainControl(ctx)).find((row) => row.id === live.domainId)).toMatchObject({
      lifecycle: "DELETED",
      purgePending: true,
    });
    await purgeMessageStorage(ctx, { messageId: ownMessage.id });
    expect((await listDomainControl(ctx)).some((row) => row.id === live.domainId)).toBe(false);
    // Deleted is final.
    await expect(prisma.domain.update({ where: { id: live.domainId }, data: { lifecycle: "ARCHIVED", archivedAt: new Date() } })).rejects.toThrow();
    // Nothing outside was touched; its setup and secrets are forgotten here.
    expect(provider.deletedDomains).not.toContain(live.providerDomainId);
    expect(await prisma.domainProviderSetup.count({ where: { domainId: live.domainId } })).toBe(0);
  });

  it("cleans up what the owner ticked: its own setup always, the provider's domain only when batmail made it", async () => {
    const created = await liveDomain("cleancreated");
    const adopted = await liveDomain("cleanadopted", { ownership: { adoptedWith: { sendingEnabled: false, receivingEnabled: false } } });
    const createdPlan = await plan(created.domainId);
    const adoptedPlan = await plan(adopted.domainId);
    // An adopted domain is never offered for deletion.
    expect(adoptedPlan.cleanup.map((option) => option.kind)).toEqual(["provider_setup"]);
    await expect(archive(created.domainId, createdPlan.cleanup.map((option) => option.id))).resolves.toMatchObject({
      lifecycle: "ARCHIVED",
      cleanup: { pending: false, errorCode: null },
    });
    expect(provider.removedWebhooks).toContain(`wh-cleancreated-${run}`);
    expect(provider.deletedDomains).toContain(created.providerDomainId);
    expect(await prisma.domainProviderSetup.count({ where: { id: created.setupId } })).toBe(0);

    await archive(adopted.domainId, adoptedPlan.cleanup.map((option) => option.id));
    expect(provider.released).toContain(adopted.providerDomainId);
    expect(provider.deletedDomains).not.toContain(adopted.providerDomainId);
    // An archive keeps the setup (and the provider's id) for restoring.
    expect(await prisma.domainProviderSetup.findUniqueOrThrow({ where: { id: adopted.setupId } })).toMatchObject({
      webhookId: null,
      providerDomainId: adopted.providerDomainId,
    });
    // Connections are always kept.
    expect(await prisma.providerConnection.count({ where: { id: { in: [created.connectionId, adopted.connectionId] }, status: "ACTIVE" } })).toBe(2);
  });

  it("refuses a plan the owner didn't see", async () => {
    const live = await liveDomain("planhash");
    await expect(archiveDomain(testContext(), live.domainId, { cleanup: [], planHash: "0".repeat(64) })).rejects.toMatchObject({
      code: "DOMAIN_LIFECYCLE_PLAN_CHANGED",
    });
    const current = await plan(live.domainId);
    await expect(archiveDomain(testContext(), live.domainId, { cleanup: ["provider:not-offered"], planHash: current.planHash })).rejects.toMatchObject({
      code: "DOMAIN_LIFECYCLE_PLAN_CHANGED",
    });
    expect((await domainRow(live.domainId)).lifecycle).toBe("ACTIVE");
  });

  it("holds the name while cleanup is unfinished, and never cleans up once the name is in use elsewhere", async () => {
    const live = await liveDomain("pending");
    const current = await plan(live.domainId);
    provider.failWebhookRemove = true;
    try {
      await expect(archive(live.domainId, current.cleanup.map((option) => option.id))).resolves.toMatchObject({
        lifecycle: "ARCHIVED",
        cleanup: { pending: true, errorCode: "DOMAIN_PROVIDER_TEMPORARILY_UNAVAILABLE" },
      });
    } finally {
      provider.failWebhookRemove = false;
    }
    // Adding or restoring the name waits for the cleanup.
    const connection = await resendConnection("pending-new");
    await expect(createDomainControl(testContext(), { name: live.name, ...pick(connection), fresh: true, webhookBaseUrl: null })).rejects.toMatchObject({
      code: "DOMAIN_CLEANUP_UNFINISHED",
    });
    await expect(restoreDomain(testContext(), live.domainId, pick(live.connectionId))).rejects.toMatchObject({
      code: "DOMAIN_CLEANUP_UNFINISHED",
    });
    // A domain of the name in use elsewhere (as if it slipped in): the
    // cleanup never reaches the provider, and is dropped.
    const elsewhere = await prisma.domain.create({ data: { name: live.name } });
    const removedBefore = provider.removedWebhooks.length;
    await expect(finishDomainCleanup(testContext(), live.domainId)).resolves.toEqual({ pending: false, errorCode: "DOMAIN_NAME_IN_USE" });
    expect(provider.removedWebhooks.length).toBe(removedBefore);
    expect(provider.deletedDomains).not.toContain(live.providerDomainId);
    await prisma.domain.delete({ where: { id: elsewhere.id } });
  });

  it("answers a repeated request with where the domain already is, changing nothing", async () => {
    const live = await liveDomain("repeat");
    const first = await plan(live.domainId);
    await expect(archiveDomain(testContext(), live.domainId, { cleanup: [], planHash: first.planHash })).resolves.toMatchObject({
      lifecycle: "ARCHIVED",
    });
    const archivedAt = (await domainRow(live.domainId)).archivedAt;
    // The same archive again, a finish, a cancel with nothing to cancel.
    await expect(archiveDomain(testContext(), live.domainId, { cleanup: [], planHash: first.planHash })).resolves.toMatchObject({
      lifecycle: "ARCHIVED",
      cleanup: { pending: false },
    });
    await expect(finishArchive(testContext(), live.domainId, {})).resolves.toMatchObject({ lifecycle: "ARCHIVED" });
    await expect(cancelRestore(testContext(), live.domainId)).resolves.toBeTruthy();
    expect((await domainRow(live.domainId)).archivedAt).toEqual(archivedAt);
    expect(await prisma.auditEvent.count({ where: { targetId: live.domainId, action: "domain.archive" } })).toBe(1);
    // The same delete twice.
    await remove(live.domainId, live.name);
    await expect(
      deleteDomain(testContext(), live.domainId, { confirmName: live.name, planHash: first.planHash }),
    ).resolves.toMatchObject({ lifecycle: "DELETED" });
    expect(await prisma.auditEvent.count({ where: { targetId: live.domainId, action: "domain.delete" } })).toBe(1);
  });

  describe("mail racing an archive", () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    /** Waits until Postgres shows a request for the domain's lock still waiting, in that mode. */
    async function waitingFor(domainId: string, mode: "ExclusiveLock" | "ShareLock", count = 1) {
      for (let i = 0; i < 500; i += 1) {
        const [row] = await prisma.$queryRaw<Array<{ waiting: bigint }>>`
          SELECT count(*) AS waiting FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted AND mode = ${mode}
            AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${`domain-switch:${domainId}`}, 0)
        `;
        if (Number(row!.waiting) >= count) return;
        await sleep(10);
      }
      throw new Error(`no ${mode} request waiting`);
    }

    it("waits for a notice being accepted as it starts, then delivers that mail before it finishes", async () => {
      const live = await liveDomain("raceaccept");
      const address = live.accounts[0]!.emailAddress;
      const id = `em-raceaccept-${run}`;
      provider.raw.set(id, {
        to: [address],
        receivedAt: new Date(),
        bytes: buildRawEmail({ from: "a@example.net", to: [address], subject: id, messageId: `<${id}@x>`, text: "x" }),
      });
      // A webhook is mid-way through accepting a notice: it holds the
      // domain's lock shared until its receipt commits.
      const { lockDomainShared } = await import("@/modules/domains/infrastructure/domain-lock");
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holding = () => {};
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });
      const accepting = prisma.$transaction(
        async (transaction) => {
          await lockDomainShared(transaction, ctx, live.domainId);
          holding();
          await gate;
          await transaction.inboundReceipt.create({
            data: {
              domainId: live.domainId,
              connectionId: live.connectionId,
              provider: "resend",
              providerEmailId: id,
              providerEventId: `evt-${id}`,
              payloadHash: crypto.createHash("sha256").update(id).digest("hex"),
              source: "webhook",
              status: "pending",
              attemptCount: 0,
            },
          });
        },
        { timeout: 60_000 },
      );
      await held;
      let settled = false;
      const archiving = archive(live.domainId).finally(() => {
        settled = true;
      });
      await waitingFor(live.domainId, "ExclusiveLock");
      expect(settled).toBe(false);
      release();
      await accepting;
      // The notice it waited for is counted, and its mail still arrives.
      await expect(archiving).resolves.toMatchObject({ lifecycle: "ARCHIVING", openReceipts: 1 });
      await expect(deliver(live, { id, to: [address], subject: id, accept: false })).resolves.toMatchObject({
        status: "imported",
      });
      await expect(finishArchive(testContext(), live.domainId, {})).resolves.toMatchObject({ lifecycle: "ARCHIVED" });
      expect(await prisma.message.count({ where: { rfcMessageId: `<${id}@example.net>` } })).toBe(1);
    });

    it("refuses a notice that arrives while the archive commits, and keeps nothing of it", async () => {
      const live = await liveDomain("racelate");
      const id = `em-racelate-${run}`;
      // Someone else holds the lock shared, so the archive queues for it,
      // and the late notice queues behind the archive.
      const { lockDomainShared } = await import("@/modules/domains/infrastructure/domain-lock");
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holding = () => {};
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });
      const other = prisma.$transaction(
        async (transaction) => {
          await lockDomainShared(transaction, ctx, live.domainId);
          holding();
          await gate;
        },
        { timeout: 60_000 },
      );
      await held;
      const archiving = archive(live.domainId);
      await waitingFor(live.domainId, "ExclusiveLock");
      const late = recordWebhookReceipt(ctx, { ...notice(id), domainId: live.domainId, connectionId: live.connectionId });
      await waitingFor(live.domainId, "ShareLock");
      release();
      await other;
      await expect(archiving).resolves.toMatchObject({ lifecycle: "ARCHIVED", openReceipts: 0 });
      await expect(late).resolves.toEqual({ status: "domain_removed" });
      expect(await prisma.inboundReceipt.count({ where: { domainId: live.domainId } })).toBe(0);
      // A pipeline run for it anyway (a catch-up, say) stores nothing.
      await expect(
        deliver(live, { id, to: [live.accounts[0]!.emailAddress], subject: id, accept: false }),
      ).resolves.toEqual({ status: "discarded" });
      expect(await prisma.message.count({ where: { rfcMessageId: `<${id}@example.net>` } })).toBe(0);
    });
  });

  it("refuses a restore whose address is in use elsewhere, naming it, and changes nothing", async () => {
    const live = await liveDomain("taken", { locals: ["hello", "sales"] });
    await archive(live.domainId);
    // Meanwhile an address of the same name is in use on another domain.
    const other = await liveDomain("takenother");
    await prisma.account.update({ where: { id: other.accounts[0]!.id }, data: { emailAddress: `sales@${live.name}` } });
    await expect(restoreDomain(testContext(), live.domainId, pick(live.connectionId))).rejects.toMatchObject({
      code: "DOMAIN_ADDRESS_IN_USE",
      addresses: [`sales@${live.name}`],
    });
    expect(await domainRow(live.domainId)).toMatchObject({ lifecycle: "ARCHIVED", restoreStartedAt: null });
    expect(
      await prisma.account.count({ where: { domainId: live.domainId, archivedAt: { not: null } } }),
    ).toBe(2);
  });

  describe("archived-period mail on every path", () => {
    async function restored(label: string) {
      const live = await liveDomain(label);
      await archive(live.domainId);
      await restoreDomain(testContext(), live.domainId, pick(live.connectionId));
      const since = (await domainRow(live.domainId)).receivingSince!;
      return { ...live, since, during: new Date(since.getTime() - 60 * 60 * 1000) };
    }

    function receivingAs(name: "ses" | "cloudflare" | "resend", recent: InboundNotice[] = []): ReceivingProvider {
      return {
        provider: name,
        maxRawBytes: 40 * 1024 * 1024,
        trustedAuthServIds: [],
        noticePerRecipient: false,
        async fetchRaw(notice: { providerMessageId: string }) {
          const email = provider.raw.get(notice.providerMessageId)!;
          return {
            providerMessageId: notice.providerMessageId,
            bytes: email.bytes,
            receivedAt: email.receivedAt,
            envelopeRecipients: email.to,
            verdict: null,
          };
        },
        async acknowledge(notice: { providerMessageId: string }) {
          provider.acknowledged.push(notice.providerMessageId);
        },
        async listRecent() {
          return { notices: recent };
        },
      } as unknown as ReceivingProvider;
    }

    function stored(id: string, to: string, receivedAt: Date) {
      provider.raw.set(id, {
        to: [to],
        receivedAt,
        bytes: buildRawEmail({ from: "a@example.net", to: [to], subject: id, messageId: `<${id}@example.net>`, text: "x" }),
      });
    }

    it("drops a queued notice (SES, Cloudflare) from while it was archived, and takes newer mail", async () => {
      const live = await restored("queue");
      const address = live.accounts[0]!.emailAddress;
      // The restored domain also has a queue-reading provider.
      const ses = await prisma.providerConnection.create({
        data: { provider: "ses", name: `SES ${run}`, capabilities: ["receiving"], checkedAt: new Date() },
      });
      await prisma.domainProviderSetup.create({
        data: { domainId: live.domainId, connectionId: ses.id, provider: "ses", receivingEnabled: true },
      });
      const old = `em-q-old-${run}`;
      const fresh = `em-q-new-${run}`;
      stored(old, address, live.during);
      stored(fresh, address, new Date());
      const removed: string[] = [];
      let served = false;
      const queue = {
        provider: "ses" as const,
        async read(): Promise<QueuedNotice[]> {
          if (served) return [];
          served = true;
          return [
            { handle: "h-old", kind: "inbound", notice: { providerMessageId: old, recipients: [address], occurredAt: live.during } },
            { handle: "h-new", kind: "inbound", notice: { providerMessageId: fresh, recipients: [address], occurredAt: new Date() } },
          ];
        },
        async remove(_scope: unknown, handle: string) {
          removed.push(handle);
        },
        async postpone() {},
      };
      const [result] = await readNoticeQueues(ctx, {
        domainId: live.domainId,
        partsFor: async () => ({ queue, receiving: receivingAs("ses") }),
      });
      expect(result).toMatchObject({ imported: 1 });
      // Both are taken off the queue: the old one is settled, never collected.
      expect(removed.sort()).toEqual(["h-new", "h-old"]);
      expect(await prisma.inboundReceipt.findFirstOrThrow({ where: { providerEmailId: old } })).toMatchObject({
        status: "discarded",
        lastErrorCode: "RECEIVED_BEFORE_BOUNDARY",
      });
      expect(await prisma.message.count({ where: { rfcMessageId: `<${old}@example.net>` } })).toBe(0);
      expect(await prisma.message.count({ where: { rfcMessageId: `<${fresh}@example.net>` } })).toBe(1);
    });

    it("skips archived-period mail in catch-up, and never fetches it again", async () => {
      const live = await restored("catchup");
      const address = live.accounts[0]!.emailAddress;
      const old = `em-c-old-${run}`;
      const fresh = `em-c-new-${run}`;
      stored(old, address, live.during);
      stored(fresh, address, new Date());
      const recent: InboundNotice[] = [
        { providerMessageId: fresh, recipients: [address], occurredAt: new Date() },
        { providerMessageId: old, recipients: [address], occurredAt: live.during },
      ];
      const receiving = receivingAs("resend", recent);
      const [first] = await catchUpReceivedMail(ctx, { domainId: live.domainId, receivingFor: async () => receiving });
      expect(first).toMatchObject({ imported: 1 });
      expect(await prisma.message.count({ where: { rfcMessageId: `<${old}@example.net>` } })).toBe(0);
      // Next time both are known: nothing is fetched again.
      const [second] = await catchUpReceivedMail(ctx, { domainId: live.domainId, receivingFor: async () => receiving });
      expect(second).toMatchObject({ imported: 0, duplicates: 2 });
    });
  });
});
