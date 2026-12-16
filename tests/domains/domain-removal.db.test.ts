/**
 * Deleting a domain removes everything: one transaction deletes the
 * domain's mail, drafts and addresses inside batmail (content goes once no
 * remaining address, active, archived or retired, holds it); then only
 * what the owner ticked is deleted at the providers. DNS cleanup is tested
 * in cleanup-safety. Runs on the throwaway loopback Postgres of the guarded
 * migration validation; providers and storage are in memory.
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

const provider = vi.hoisted(() => ({
  deletedDomains: [] as string[],
  removedWebhooks: [] as string[],
  raw: new Map<string, { bytes: Uint8Array; to: string[] }>(),
  /** Holds fetchRaw until released: a delivery racing the removal. */
  fetchGate: null as Promise<void> | null,
  atFetch: false,
  /** One notice per recipient (like SES and Cloudflare): copies join one message. */
  perRecipient: false,
  cloudflareTornDown: [] as string[],
}));

const objects = vi.hoisted(() => new Map<string, Uint8Array>());
/** The DNS host the removal reaches: none until a test sets one. */
const dns = vi.hoisted(() => ({ fetchImpl: null as typeof fetch | null }));

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `removal-${bucket}`,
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

vi.mock("@/modules/domains/infrastructure/domain-control", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/modules/domains/infrastructure/domain-control")>();
  const { CloudflareDnsProvider } = await import("@/platform/email-providers/cloudflare/cloudflare-dns-provider");
  const { ACCOUNT_ID } = await import("./support/fake-cloudflare-dns");
  return {
    ...original,
    async dnsProviderFor() {
      if (!dns.fetchImpl) throw new original.DomainControlError("DNS_PROVIDER_NOT_CONFIGURED", 409);
      return new CloudflareDnsProvider("token", ACCOUNT_ID, dns.fetchImpl);
    },
  };
});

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
      if (name === "cloudflare") {
        // A Cloudflare setup: its own resources and Email Sending domain.
        return {
          provider: "cloudflare",
          checkCredential: async () => ["receiving", "sending", "domain_setup"],
          domainSetup: {
            name: "cloudflare",
            async getWebhook(id: string) {
              return { provider: "cloudflare", id, endpoint: "", status: "ENABLED", events: [] };
            },
            async removeWebhook() {},
            async removeDomain() {},
            async removeOwnResources(id: string) {
              provider.cloudflareTornDown.push(id);
            },
            async deleteProviderDomain(id: string) {
              provider.deletedDomains.push(id);
            },
          },
        };
      }
      if (name !== "resend") throw new Error("wrong adapter");
      return {
        provider: "resend",
        checkCredential: async () => ["receiving", "sending", "domain_setup"],
        receiving: {
          provider: "resend",
          maxRawBytes: 40 * 1024 * 1024,
          trustedAuthServIds: [],
          get noticePerRecipient() {
            return provider.perRecipient;
          },
          async fetchRaw(notice: { providerMessageId: string }) {
            if (provider.fetchGate) {
              provider.atFetch = true;
              await provider.fetchGate;
            }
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
          removeDeletesDomain: true,
          async findDomainByName() {
            return null;
          },
          async getDomain(id: string) {
            return snapshot(id, "unused");
          },
          async createDomain(domainName: string) {
            return snapshot(`rd-${crypto.randomUUID()}`, domainName);
          },
          async configureDomainCapabilities(id: string, input: { receivingEnabled: boolean; sendingEnabled: boolean }) {
            return { ...snapshot(id, "unused"), ...input };
          },
          async verifyDomain(id: string) {
            return snapshot(id, "unused");
          },
          async getWebhook(id: string) {
            return { provider: "resend", id, endpoint: "https://hooks.example", status: "ENABLED", events: [] };
          },
          async removeDomain(id: string) {
            provider.deletedDomains.push(id);
          },
          async deleteProviderDomain(id: string) {
            provider.deletedDomains.push(id);
          },
          async removeWebhook(id: string) {
            provider.removedWebhooks.push(id);
          },
        },
      };
    },
  };
});

import { prisma } from "@/platform/db/prisma";
import {
  deleteDomain,
  describeDomainLifecycle,
} from "@/modules/domains/infrastructure/domain-lifecycle";
import { createManagedAddress } from "@/modules/addresses/infrastructure/managed-addresses";
import {
  adapterFor,
  credentialPurposeFor,
  webhookSecretPurposeFor,
} from "@/platform/email-providers/registry";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { recordWebhookReceipt } from "@/modules/inbound/infrastructure/inbound-receipts";
import { ingestInboundEmail } from "@/modules/inbound/infrastructure/inbound-pipeline";
import { purgeMessageStorage } from "@/modules/mail-storage/infrastructure/purge-message-storage";
import { reconcileMailStorage } from "@/modules/mail-storage/infrastructure/storage-reconciliation";
import { requestPurgeIfUnreferenced } from "@/modules/mailbox/infrastructure/message-references";
import { createDraft, DraftError } from "@/modules/drafts/infrastructure/draft-service";
import { buildRawEmail } from "../providers/support/mime";
import { testContext } from "../support/context";
import { asWeb, clientOf } from "../support/db-logins";

const ctx = testContext();

describe("deleting a domain deletes everything inside", () => {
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

  /** A live domain batmail created at Resend, with its webhook, addresses and asked DNS records. */
  async function liveDomain(
    label: string,
    options: {
      connectionId?: string;
      locals?: string[];
      records?: Array<{ type: string; name: string; value: string; priority?: number | null }>;
    } = {},
  ) {
    const name = `${label}.${run}.removal.example`;
    const connectionId = options.connectionId ?? (await resendConnection(label));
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
        providerDomainId: `rd-${label}-${run}`,
        providerState: { createdHere: true },
        webhookId: `wh-${label}-${run}`,
        webhookSecretVaultItemId: secret,
        receivingEnabled: true,
        sendingEnabled: true,
      },
    });
    for (const [index, record] of (options.records ?? []).entries()) {
      await prisma.domainDnsRecord.create({
        data: {
          domainId: domain.id,
          setupId: setup.id,
          providerRecord: `record-${index}`,
          type: record.type,
          name: record.name.replace("@", name),
          value: record.value,
          priority: record.priority ?? null,
          checkedAt: new Date(),
        },
      });
    }
    const accounts = await Promise.all(
      (options.locals ?? ["hello"]).map((local) =>
        prisma.account.create({ data: { domainId: domain.id, emailAddress: `${local}@${name}` } }),
      ),
    );
    return { name, domainId: domain.id, connectionId, setupId: setup.id, secret, accounts };
  }

  /** Delivers one email through a domain's own receiving path. */
  async function deliver(
    live: { domainId: string; connectionId: string },
    email: { id: string; to: string[]; messageId: string; subject: string },
    bytes?: Uint8Array,
  ) {
    provider.raw.set(email.id, {
      to: email.to,
      bytes:
        bytes ??
        buildRawEmail({ from: "Ada <ada@example.net>", to: email.to, subject: email.subject, messageId: email.messageId, text: "Hello." }),
    });
    await recordWebhookReceipt(ctx, {
      domainId: live.domainId,
      connectionId: live.connectionId,
      provider: "resend",
      providerMessageId: email.id,
      providerEventId: `evt-${email.id}`,
      payloadHash: crypto.createHash("sha256").update(email.id).digest("hex"),
      correlationId: crypto.randomUUID(),
    });
    return ingestInboundEmail(ctx, {
      domainId: live.domainId,
      connectionId: live.connectionId,
      provider: "resend",
      providerMessageId: email.id,
      providerEventId: `evt-${email.id}`,
      payloadHash: crypto.createHash("sha256").update(email.id).digest("hex"),
      source: "webhook",
      notice: { providerMessageId: email.id, recipients: [] },
      receiving: adapterFor("resend", "re_test_key").receiving!,
      scanner: { scan: async () => ({ status: "CLEAN" as const, detailCode: null }) },
    });
  }

  /** Deletes the domain the way the dialog does, with every cleanup offered ticked. */
  async function removeDomain(live: { domainId: string; name: string }) {
    const plan = await describeDomainLifecycle(testContext(), live.domainId);
    return deleteDomain(testContext(), live.domainId, {
      confirmName: live.name,
      cleanup: plan.cleanup.map((option) => option.id),
      planHash: plan.planHash,
    });
  }

  /** Stored under its key, whatever the bucket's configured name. */
  const stored = (objectKey: string) => [...objects.keys()].some((key) => key.endsWith(`/${objectKey}`));

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  afterAll(() => {
    dns.fetchImpl = null;
    vi.restoreAllMocks();
  });

  it("deletes the domain's mail, drafts and addresses; content goes once no address keeps it", async () => {
    const live = await liveDomain("main", { locals: ["hello", "team"] });
    const other = await liveDomain("stays");
    const [hello, team] = live.accounts;
    const [keeper] = other.accounts;

    const only = await deliver(live, {
      id: `em-only-${run}`,
      to: [hello!.emailAddress, team!.emailAddress],
      messageId: `<only-${run}@example.net>`,
      subject: "Only here",
    });
    expect(only).toMatchObject({ status: "imported", mailboxCount: 2 });
    // The same email to both domains, through a provider that notifies per
    // recipient: one message, a copy on each.
    const sharedHeaders = { messageId: `<shared-${run}@example.net>`, subject: "To both" };
    provider.perRecipient = true;
    try {
      const to = [hello!.emailAddress, keeper!.emailAddress];
      const sharedBytes = buildRawEmail({ from: "Ada <ada@example.net>", to, subject: sharedHeaders.subject, messageId: sharedHeaders.messageId, text: "Hello." });
      await deliver(live, { id: `em-shared-a-${run}`, to, ...sharedHeaders }, sharedBytes);
      await deliver(other, { id: `em-shared-b-${run}`, to, ...sharedHeaders }, sharedBytes);
    } finally {
      provider.perRecipient = false;
    }
    const onlyMessage = await prisma.message.findFirstOrThrow({ where: { rfcMessageId: `<only-${run}@example.net>` } });
    const shared = await prisma.message.findMany({ where: { rfcMessageId: sharedHeaders.messageId } });
    expect(shared).toHaveLength(1);
    expect(await prisma.mailboxItem.count({ where: { messageId: shared[0]!.id } })).toBe(2);

    // A draft with a recipient and a file still in the composer.
    const draft = await prisma.draft.create({
      data: { accountId: hello!.id, subject: "Unsent", textBody: "Private words" },
    });
    await prisma.draftRecipient.create({
      data: { draftId: draft.id, type: "TO", address: "bob@example.net", normalizedAddress: "bob@example.net" },
    });
    const upload = await prisma.draftAttachment.create({
      data: {
        draftId: draft.id,
        filename: "plan.pdf",
        declaredContentType: "application/pdf",
        sizeBytes: BigInt(3),
        sha256: "a".repeat(64),
        bucket: "removal-attachments",
        objectKey: `drafts/${draft.id}/plan-${run}`,
        state: "READY",
        scanStatus: "CLEAN",
      },
    });

    const plan = await describeDomainLifecycle(testContext(), live.domainId);
    expect(plan.inside).toMatchObject({
      addresses: [hello!.emailAddress, team!.emailAddress].sort(),
      messageCount: 3,
      draftCount: 1,
    });
    // Unticked unless the owner ticks them; the provider's domain because batmail made it.
    expect(plan.cleanup).toEqual([
      { id: `provider:${live.setupId}`, kind: "provider_setup", provider: "resend", connectionName: `Resend main ${run}` },
      {
        id: `provider-domain:${live.setupId}`,
        kind: "provider_domain",
        provider: "resend",
        connectionName: `Resend main ${run}`,
        resource: "domain",
      },
    ]);

    await expect(removeDomain(live)).resolves.toMatchObject({ lifecycle: "DELETED", cleanup: { pending: false, errorCode: null } });

    // Every copy the addresses held is purged.
    expect(await prisma.mailboxItem.count({ where: { accountId: { in: [hello!.id, team!.id] }, purgedAt: null } })).toBe(0);
    // A message only they held goes, files and content.
    const purging = await prisma.message.findUniqueOrThrow({ where: { id: onlyMessage.id } });
    expect(purging.status).toBe("PURGE_PENDING");
    expect(await prisma.job.count({ where: { idempotencyKey: `purge:${onlyMessage.id}` } })).toBe(1);
    const files = await prisma.storageObject.findMany({ where: { messageId: onlyMessage.id } });
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((file) => file.state === "DELETE_PENDING")).toBe(true);
    for (const file of files) expect(stored(file.objectKey)).toBe(true);
    await purgeMessageStorage(ctx, { messageId: onlyMessage.id });
    const purged = await prisma.message.findUniqueOrThrow({ where: { id: onlyMessage.id } });
    expect(purged).toMatchObject({ status: "PURGED", subject: null, textBody: null, fromName: null, fromAddress: "" });
    expect(await prisma.messageRecipient.count({ where: { messageId: onlyMessage.id } })).toBe(0);
    for (const file of files) expect(stored(file.objectKey)).toBe(false);

    // The shared one stays whole for the address that keeps it.
    const kept = await prisma.message.findUniqueOrThrow({ where: { id: shared[0]!.id } });
    expect(kept).toMatchObject({ status: "READY", subject: "To both" });
    expect(await prisma.mailboxItem.count({ where: { messageId: kept.id, accountId: keeper!.id, purgedAt: null } })).toBe(1);
    const keptFiles = await prisma.storageObject.findMany({ where: { messageId: kept.id } });
    expect(keptFiles.every((file) => file.state === "AVAILABLE")).toBe(true);
    for (const file of keptFiles) expect(stored(file.objectKey)).toBe(true);

    // The draft is discarded with its words; its file is deleted by the worker.
    expect(await prisma.draft.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({
      status: "DISCARDED",
      subject: null,
      textBody: null,
    });
    expect(await prisma.draftRecipient.count({ where: { draftId: draft.id } })).toBe(0);
    expect((await prisma.draftAttachment.findUniqueOrThrow({ where: { id: upload.id } })).state).toBe("DETACHED");
    expect(
      await prisma.job.count({ where: { idempotencyKey: `delete-draft-attachment:${upload.id}` } }),
    ).toBe(1);

    // The addresses are deleted, their names free again.
    const tombstones = await prisma.account.findMany({ where: { domainId: live.domainId } });
    expect(tombstones.every((account) => account.deletedAt && account.emailAddress.endsWith(`@${live.name}`))).toBe(true);

    // Outside: Resend's domain and the webhook (ticked); connections are always kept.
    expect(provider.deletedDomains).toContain(`rd-main-${run}`);
    expect(provider.removedWebhooks).toContain(`wh-main-${run}`);
    expect((await prisma.providerConnection.findUniqueOrThrow({ where: { id: live.connectionId } })).status).toBe("ACTIVE");
    expect((await prisma.providerConnection.findUniqueOrThrow({ where: { id: other.connectionId } })).status).toBe("ACTIVE");

    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "domain.delete", targetId: live.domainId } });
    expect(audit.safeMetadata).toMatchObject({ mailboxCount: 2, messageCount: 3, draftCount: 1 });
    expect(JSON.stringify(audit.safeMetadata)).not.toContain(live.name);
  });

  it("still refuses any other change to frozen content; a purged message can only be emptied", async () => {
    const live = await liveDomain("frozen");
    const [hello] = live.accounts;
    await deliver(live, { id: `em-frozen-${run}`, to: [hello!.emailAddress], messageId: `<frozen-${run}@example.net>`, subject: "Frozen" });
    const message = await prisma.message.findFirstOrThrow({ where: { rfcMessageId: `<frozen-${run}@example.net>` } });
    // Ready: nothing changes, not even to empty.
    await expect(prisma.message.update({ where: { id: message.id }, data: { subject: null } })).rejects.toThrow();
    await expect(
      prisma.messageRecipient.deleteMany({ where: { messageId: message.id } }),
    ).rejects.toThrow();
    // Purged: only emptied, never rewritten, and nothing added.
    await prisma.message.update({ where: { id: message.id }, data: { status: "PURGE_PENDING", purgeRequestedAt: new Date() } });
    await expect(
      prisma.message.update({ where: { id: message.id }, data: { status: "PURGED", subject: "Rewritten" } }),
    ).rejects.toThrow();
    await prisma.message.update({ where: { id: message.id }, data: { status: "PURGED", subject: null } });
    await expect(prisma.message.update({ where: { id: message.id }, data: { textBody: "Rewritten" } })).rejects.toThrow();
    await expect(
      prisma.messageRecipient.create({
        data: { messageId: message.id, type: "TO", address: "eve@example.net", normalizedAddress: "eve@example.net" },
      }),
    ).rejects.toThrow();
    await expect(prisma.messageRecipient.deleteMany({ where: { messageId: message.id } })).resolves.toBeTruthy();
  });

  it("frees the addresses' names for the domain added again", async () => {
    const live = await liveDomain("again");
    await removeDomain(live);
    const connectionId = await resendConnection("againnew");
    const again = await prisma.domain.create({
      data: { name: live.name, receivingConnectionId: connectionId, receivingEnabled: true, verified: true },
    });
    await expect(createManagedAddress(testContext(), { localpart: "hello", domain: live.name })).resolves.toBeTruthy();
    expect(await prisma.account.count({ where: { domainId: again.id, emailAddress: `hello@${live.name}` } })).toBe(1);
  });

  it("discards a delivery racing the delete, and stores nothing of it", async () => {
    const live = await liveDomain("race");
    const [hello] = live.accounts;
    let release = () => {};
    provider.fetchGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    provider.atFetch = false;
    try {
      const delivering = deliver(live, {
        id: `em-race-${run}`,
        to: [hello!.emailAddress],
        messageId: `<race-${run}@example.net>`,
        subject: "Racing",
      });
      delivering.catch(() => {});
      for (let i = 0; i < 500 && !provider.atFetch; i += 1) await sleep(10);
      expect(provider.atFetch).toBe(true);
      await removeDomain(live);
      provider.fetchGate = null;
      release();
      await expect(delivering).resolves.toEqual({ status: "discarded" });
    } finally {
      provider.fetchGate = null;
      release();
    }
    const receipt = await prisma.inboundReceipt.findFirstOrThrow({ where: { domainId: live.domainId } });
    expect(receipt.status).toBe("discarded");
    expect(await prisma.message.count({ where: { rfcMessageId: `<race-${run}@example.net>` } })).toBe(0);
    expect(await prisma.mailboxItem.count({ where: { accountId: hello!.id } })).toBe(0);
  });

  it("purges a message staged when the delete landed, and stores none of its files", async () => {
    const live = await liveDomain("racestaged");
    const [hello] = live.accounts;
    // Staged by an earlier try that failed after storing: the removal
    // discards its receipt and purges what was staged.
    provider.raw.set(`em-staged-${run}`, {
      to: [hello!.emailAddress],
      bytes: buildRawEmail({
        from: "Ada <ada@example.net>",
        to: [hello!.emailAddress],
        subject: "Staged",
        messageId: `<staged-${run}@example.net>`,
        text: "Hello.",
      }),
    });
    const putMailObject = (await import("@/platform/storage/mail-objects")).putMailObject as unknown as (input: unknown) => Promise<void>;
    let failed = false;
    const storage = await import("@/platform/storage/mail-objects");
    const spy = vi.spyOn(storage, "putMailObject").mockImplementation(async (input) => {
      if (!failed) {
        failed = true;
        throw new Error("storage unavailable");
      }
      return putMailObject(input);
    });
    try {
      await expect(
        deliver(live, { id: `em-staged-${run}`, to: [hello!.emailAddress], messageId: `<staged-${run}@example.net>`, subject: "Staged" }),
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    const staged = await prisma.message.findFirstOrThrow({ where: { rfcMessageId: `<staged-${run}@example.net>` } });
    expect(staged.status).toBe("STAGING");

    await removeDomain(live);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: staged.id } })).status).toBe("PURGE_PENDING");
    expect((await prisma.inboundReceipt.findFirstOrThrow({ where: { domainId: live.domainId } })).status).toBe("discarded");
    expect(await prisma.mailboxItem.count({ where: { messageId: staged.id } })).toBe(0);
  });

  describe("what deleting leaves behind", () => {
    /** A sent message of `account`'s, with the draft it came from, a recipient and a named file. */
    async function sentMail(accountId: string, marker: string) {
      const thread = await prisma.thread.create({ data: {} });
      const message = await prisma.message.create({
        data: {
          threadId: thread.id,
          sendingAccountId: accountId,
          direction: "OUTBOUND",
          fromAddress: "hello@example.org",
          subject: `Subject ${marker}`,
          textBody: `Body ${marker}`,
        },
      });
      await prisma.messageRecipient.create({
        data: { messageId: message.id, type: "TO", address: "bob@example.net", normalizedAddress: "bob@example.net" },
      });
      await prisma.messageAttachment.create({
        data: { messageId: message.id, filename: `file-${marker}.pdf`, declaredContentType: "application/pdf" },
      });
      await prisma.message.update({ where: { id: message.id }, data: { status: "READY", readyAt: new Date() } });
      const draft = await prisma.draft.create({
        data: {
          accountId,
          status: "SENT",
          queuedMessageId: message.id,
          subject: `Subject ${marker}`,
          textBody: `Body ${marker}`,
          htmlBody: `<p>Body ${marker}</p>`,
        },
      });
      await prisma.draftRecipient.create({
        data: { draftId: draft.id, type: "TO", address: "bob@example.net", normalizedAddress: "bob@example.net" },
      });
      const upload = await prisma.draftAttachment.create({
        data: {
          draftId: draft.id,
          filename: `secret-${marker}.pdf`,
          declaredContentType: "application/pdf",
          sizeBytes: BigInt(3),
          sha256: "b".repeat(64),
          bucket: "removal-attachments",
          objectKey: `drafts/${draft.id}/${crypto.randomUUID()}`,
          state: "SENT",
          scanStatus: "CLEAN",
        },
      });
      return { message, draft, upload };
    }

    async function expectComposerErased(draftId: string, uploadId: string, marker: string) {
      const draft = await prisma.draft.findUniqueOrThrow({ where: { id: draftId } });
      expect(draft).toMatchObject({ status: "SENT", subject: null, textBody: null, htmlBody: null });
      expect(await prisma.draftRecipient.count({ where: { draftId } })).toBe(0);
      const upload = await prisma.draftAttachment.findUniqueOrThrow({ where: { id: uploadId } });
      expect(upload.filename).toBe("attachment");
      expect(JSON.stringify(upload, (_key, value) => (typeof value === "bigint" ? String(value) : value))).not.toContain(marker);
    }

    it("offers a Cloudflare setup's Email Sending domain, and tears down its own resources", async () => {
      const live = await liveDomain("cfsetup");
      const connection = await prisma.$transaction(async (transaction) => {
        const created = await transaction.providerConnection.create({
          data: {
            provider: "cloudflare",
            name: `Cloudflare ${run}`,
            capabilities: ["receiving", "sending", "domain_setup"],
            checkedAt: new Date(),
          },
        });
        const vaultItemId = await createVaultItem(transaction, ctx, {
          purpose: credentialPurposeFor("cloudflare"),
          plaintext: "cf-key",
        });
        await transaction.providerConnectionCredential.create({
          data: { connectionId: created.id, vaultItemId, verifiedAt: new Date() },
        });
        return created.id;
      });
      const setup = await prisma.domainProviderSetup.create({
        data: {
          domainId: live.domainId,
          connectionId: connection,
          provider: "cloudflare",
          providerDomainId: `zone:${live.name}`,
          providerState: { createdHere: true },
          receivingEnabled: false,
          sendingEnabled: true,
        },
      });
      const plan = await describeDomainLifecycle(testContext(), live.domainId);
      expect(plan.cleanup).toContainEqual(
        expect.objectContaining({ id: `provider-domain:${setup.id}`, provider: "cloudflare", resource: "sending_domain" }),
      );
      await expect(removeDomain(live)).resolves.toMatchObject({ cleanup: { pending: false, errorCode: null } });
      expect(provider.cloudflareTornDown).toContain(`zone:${live.name}`);
      expect(provider.deletedDomains).toContain(`zone:${live.name}`);
    });

    it("won't save a draft for an address whose domain was deleted while it was being made", async () => {
      const live = await liveDomain("draftrace");
      const [hello] = live.accounts;
      const stale = await prisma.account.findUniqueOrThrow({
        where: { id: hello!.id },
        select: { id: true, emailAddress: true, domainId: true },
      });
      await removeDomain(live);
      // The request read the sender before the removal committed.
      const spy = vi.spyOn(prisma.account, "findFirst").mockResolvedValueOnce(stale as never);
      try {
        await expect(
          createDraft(ctx, {
            accountId: hello!.id,
            subject: "Too late",
            text: "Private words",
            recipients: [{ type: "TO", address: "bob@example.net" }],
          }),
        ).rejects.toBeInstanceOf(DraftError);
      } finally {
        spy.mockRestore();
      }
      expect(await prisma.draft.count({ where: { accountId: hello!.id, status: "ACTIVE" } })).toBe(0);
      expect(await prisma.draft.count({ where: { accountId: hello!.id, subject: "Too late" } })).toBe(0);
    });

    it("stages nothing for a domain deleted between matching an address and staging", async () => {
      const live = await liveDomain("stagerace");
      const [hello] = live.accounts;
      const before = objects.size;
      // The pipeline reads through the worker's own login.
      const worker = clientOf("worker");
      const original = worker.account.findMany.bind(worker.account);
      let armed = true;
      const spy = vi.spyOn(worker.account, "findMany").mockImplementation((async (args: Parameters<typeof original>[0]) => {
        const result = await original(args);
        // The pipeline's routing read of the domain's addresses.
        const where = (args as { where?: { domainId?: string; isActive?: boolean } } | undefined)?.where;
        if (armed && where?.domainId === live.domainId && where.isActive === true && result.some((row) => (row as { id?: string }).id === hello!.id)) {
          armed = false;
          // The owner deletes the domain in the app meanwhile.
          await asWeb(() => removeDomain(live));
        }
        return result;
      }) as never);
      try {
        await expect(
          deliver(live, {
            id: `em-stagerace-${run}`,
            to: [hello!.emailAddress],
            messageId: `<stagerace-${run}@example.net>`,
            subject: "Racing the stage",
          }),
        ).resolves.toEqual({ status: "discarded" });
      } finally {
        spy.mockRestore();
      }
      expect(armed).toBe(false);
      expect((await prisma.inboundReceipt.findFirstOrThrow({ where: { domainId: live.domainId } })).status).toBe("discarded");
      expect(await prisma.message.count({ where: { rfcMessageId: `<stagerace-${run}@example.net>` } })).toBe(0);
      expect(objects.size).toBe(before);
    });

    it("a storage check reading a file never undoes its purge", async () => {
      const storage = await import("@/platform/storage/mail-objects");
      for (const outcome of ["read", "fails"] as const) {
        const live = await liveDomain(`recon${outcome}`);
        const [hello] = live.accounts;
        await deliver(live, {
          id: `em-recon-${outcome}-${run}`,
          to: [hello!.emailAddress],
          messageId: `<recon-${outcome}-${run}@example.net>`,
          subject: "Checked",
        });
        const message = await prisma.message.findFirstOrThrow({
          where: { rfcMessageId: `<recon-${outcome}-${run}@example.net>` },
        });
        const files = await prisma.storageObject.findMany({ where: { messageId: message.id } });
        const target = files[0]!.objectKey;
        const read = storage.readMailObject;
        let armed = true;
        const spy = vi.spyOn(storage, "readMailObject").mockImplementation(async (input) => {
          if (armed && input.key === target) {
            armed = false;
            // The removal lands, from the app, while the check holds the file's old state.
            await asWeb(() => removeDomain(live));
            if (outcome === "fails") throw new Error("read failed");
            return [...objects.entries()].find(([key]) => key.endsWith(`/${target}`))![1];
          }
          return read(input);
        });
        try {
          await reconcileMailStorage(ctx, { mode: "FULL" });
        } finally {
          spy.mockRestore();
        }
        expect(armed).toBe(false);
        const after = await prisma.storageObject.findMany({ where: { messageId: message.id } });
        expect(after.every((file) => file.state === "DELETE_PENDING")).toBe(true);
        await purgeMessageStorage(ctx, { messageId: message.id });
        expect((await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).status).toBe("PURGED");
        expect(stored(target)).toBe(false);
      }
    });

    it("erases the draft a sent message came from, on permanent deletion and on deleting the domain", async () => {
      const live = await liveDomain("composer");
      const [hello] = live.accounts;

      // Permanently deleting sent mail: its draft goes blank too.
      const deleted = await sentMail(hello!.id, `deleted-${run}`);
      await prisma.$transaction((transaction) =>
        requestPurgeIfUnreferenced(transaction, ctx, {
          messageId: deleted.message.id,
          now: new Date(),
        }),
      );
      expect((await prisma.message.findUniqueOrThrow({ where: { id: deleted.message.id } })).status).toBe("PURGE_PENDING");
      await expectComposerErased(deleted.draft.id, deleted.upload.id, `deleted-${run}`);

      // Removing the domain: a sent draft is erased and stays SENT; an
      // unsent one's detached file loses its name.
      const kept = await sentMail(hello!.id, `removed-${run}`);
      await prisma.mailboxItem.create({
        data: { accountId: hello!.id, messageId: kept.message.id, folder: "SENT" },
      });
      const unsent = await prisma.draft.create({ data: { accountId: hello!.id, subject: "Unsent" } });
      const detached = await prisma.draftAttachment.create({
        data: {
          draftId: unsent.id,
          filename: `unsent-${run}.pdf`,
          declaredContentType: "application/pdf",
          sizeBytes: BigInt(3),
          sha256: "c".repeat(64),
          bucket: "removal-attachments",
          objectKey: `drafts/${unsent.id}/unsent-${run}`,
          state: "DETACHED",
        },
      });
      await removeDomain(live);
      await expectComposerErased(kept.draft.id, kept.upload.id, `removed-${run}`);
      expect((await prisma.draftAttachment.findUniqueOrThrow({ where: { id: detached.id } })).filename).toBe("attachment");
      expect((await prisma.draft.findUniqueOrThrow({ where: { id: unsent.id } })).status).toBe("DISCARDED");
    });
  });
});
