/**
 * Received mail under pressure, for every receiving provider: a webhook
 * outage recovered by catch-up (ten emails, imported once, later passes and
 * the late webhooks change nothing), duplicate webhooks racing each other,
 * workers racing for one receipt, a webhook racing catch-up, one email to
 * several addresses arriving as several provider copies at once, and
 * retries racing after a storage failure and a provider timeout. Each ends
 * with exactly one message, one copy per address, and no stored file that
 * no row names. Runs on the throwaway loopback Postgres of the guarded
 * migration validation; storage and the provider are in memory.
 */
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createResendHarness } from "../providers/support/resend-harness";
import { createCloudflareHarness } from "../providers/support/cloudflare-harness";
import type { Delivery, ReceivingHarness } from "../providers/support/receiving-harness";
import { buildRawEmail } from "../providers/support/mime";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const state = vi.hoisted(() => ({
  objects: new Map<string, Uint8Array>(),
  failPuts: 0,
  harness: null as ReceivingHarness | null,
}));

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `resilience-${bucket}`,
  async putMailObject(input: { bucket: string; key: string; bytes: Uint8Array }) {
    if (state.failPuts > 0) {
      state.failPuts -= 1;
      throw new Error("storage unavailable");
    }
    state.objects.set(`${input.bucket}/${input.key}`, new Uint8Array(input.bytes));
  },
  async readMailObject(input: { bucket: string; key: string }) {
    const bytes = state.objects.get(`${input.bucket}/${input.key}`);
    if (!bytes) throw new Error("NoSuchKey");
    return bytes;
  },
  async deleteMailObject(input: { bucket: string; key: string }) {
    state.objects.delete(`${input.bucket}/${input.key}`);
  },
  async headMailObject() {
    return null;
  },
  async listMailObjects() {
    return [];
  },
}));

vi.mock("@/modules/attachments/infrastructure/attachment-security", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/modules/attachments/infrastructure/attachment-security")>()),
  createConfiguredAttachmentScanner: () => ({
    scan: async () => ({ status: "CLEAN" as const, detailCode: null }),
  }),
}));

vi.mock("@/platform/email-providers/registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/email-providers/registry")>();
  return {
    ...original,
    adapterFor(provider: string, secret: string) {
      const harness = state.harness!;
      if (provider !== harness.provider || !secret) throw new Error("wrong adapter");
      return {
        provider: harness.provider,
        checkCredential: async () => ["receiving", "sending", "domain_setup"],
        receiving: harness.receiving,
      };
    },
  };
});

import { prisma } from "@/platform/db/prisma";
import { handleWorkerJob } from "@/worker/handlers";
import { WorkerJobError } from "@/platform/jobs/domain/job-contracts";
import { catchUpReceivedMail } from "@/modules/inbound/infrastructure/catch-up";
import { handleProviderWebhook } from "@/modules/inbound/infrastructure/provider-webhook";
import { WebhookRateLimiter } from "@/modules/inbound/domain/webhook-rate-limit";
import { credentialPurposeFor, webhookSecretPurposeFor } from "@/platform/email-providers/registry";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { testContext } from "../support/context";

const ctx = testContext();
const harnesses: Array<() => ReceivingHarness> = [createResendHarness, createCloudflareHarness];

function id(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}

describe.each(harnesses.map((make) => [make().provider, make] as const))(
  "%s under pressure",
  (_provider, makeHarness) => {
    const harness = makeHarness();
    const run = crypto.randomBytes(4).toString("hex");
    const webhookSecret = harness.newWebhookSecret();
    // A generous limit: these tests are about races, not the rate limit.
    const limiter = new WebhookRateLimiter({
      perSource: { capacity: 10_000, refillPerSecond: 1_000 },
      perDomain: { capacity: 10_000, refillPerSecond: 1_000 },
      refusedCost: 1,
      maxTracked: 100,
    });
    let connectionId = "";
    let domainId = "";
    let domainName = "";
    let addresses: string[] = [];

    beforeAll(async () => {
      state.harness = harness;
      vi.spyOn(console, "error").mockImplementation(() => {});
      connectionId = (
        await prisma.$transaction(async (transaction) => {
          const created = await transaction.providerConnection.create({
            data: {
              provider: harness.provider,
              name: `Resilience ${run}`,
              capabilities: ["receiving", "sending", "domain_setup"],
              checkedAt: new Date(),
            },
          });
          const vaultItemId = await createVaultItem(transaction, ctx, {
            purpose: credentialPurposeFor(harness.provider),
            plaintext: `resilience_key_${run}`,
          });
          await transaction.providerConnectionCredential.create({
            data: { connectionId: created.id, vaultItemId, verifiedAt: new Date() },
          });
          return created;
        })
      ).id;
      domainName = `${run}.resilience.example`;
      domainId = (
        await prisma.domain.create({
          data: {
            name: domainName,
            receivingConnectionId: connectionId,
            sendingConnectionId: connectionId,
            receivingEnabled: true,
            sendingEnabled: true,
            verified: true,
            verificationStatus: "VERIFIED",
          },
        })
      ).id;
      await prisma.$transaction(async (transaction) => {
        const secretId = await createVaultItem(transaction, ctx, {
          purpose: webhookSecretPurposeFor(harness.provider),
          plaintext: webhookSecret,
        });
        await transaction.domainProviderSetup.create({
          data: {
            domainId,
            connectionId,
            provider: harness.provider,
            providerDomainId: `provider-domain-${run}`,
            verificationStatus: "VERIFIED",
            sendingEnabled: true,
            receivingEnabled: true,
            webhookId: `webhook-${run}`,
            webhookSecretVaultItemId: secretId,
          },
        });
      });
      addresses = ["ada", "grace", "linus"].map((local) => `${local}@${domainName}`);
      for (const emailAddress of addresses) {
        await prisma.account.create({ data: { domainId, emailAddress } });
      }
    });

    beforeEach(() => {
      state.harness = harness;
      state.failPuts = 0;
      vi.stubGlobal("fetch", harness.fetch);
    });

    afterAll(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    const deliveries = new Map<string, Delivery[]>();
    function deliver(emailId: string, recipients: string[], text = "Hello.", to = recipients) {
      const raw = buildRawEmail({
        from: "Ada Lovelace <ada@example.net>",
        to,
        subject: `Resilience ${emailId}`,
        messageId: `<${emailId}@example.net>`,
        text,
      });
      const made = harness.deliver({ providerMessageId: emailId, raw, recipients });
      deliveries.set(emailId, made);
      return made;
    }
    function idsOf(emailId: string) {
      return (deliveries.get(emailId) ?? []).map((delivery) => delivery.providerMessageId);
    }

    function signedNotices(emailId: string, eventId = id("evt")) {
      return (deliveries.get(emailId) ?? []).map((delivery) =>
        harness.signInbound(
          {
            eventId: harness.distinctEventIds ? eventId : delivery.providerMessageId,
            providerMessageId: delivery.providerMessageId,
            recipients: delivery.recipients,
          },
          webhookSecret,
        ),
      );
    }

    async function post(signed: { body: string; headers: Record<string, string> }) {
      const response = await handleProviderWebhook(
        ctx,
        new NextRequest(`https://hooks.resilience.example/api/webhooks/${harness.provider}/${domainId}`, {
          method: "POST",
          body: signed.body,
          headers: signed.headers,
        }),
        harness.provider,
        domainId,
        { limiter },
      );
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    }

    async function processReceiptOf(providerMessageId: string) {
      const receipt = await prisma.inboundReceipt.findFirstOrThrow({
        where: { provider: harness.provider, providerEmailId: providerMessageId },
        select: { id: true },
      });
      return handleWorkerJob(ctx, {
        id: crypto.randomUUID(),
        correlationId: crypto.randomUUID(),
        queue: "inbound",
        type: "mail.process_inbound_receipt",
        payload: { receiptId: receipt.id },
        attemptCount: 1,
        maxAttempts: 8,
        idempotencyKey: `resilience:${receipt.id}`,
        leaseOwner: "resilience",
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
    }

    async function messagesOf(emailId: string) {
      return prisma.message.findMany({
        where: { provider: harness.provider, providerMessageId: { in: idsOf(emailId) } },
        include: { mailboxItems: { include: { account: true } }, storageObjects: true },
      });
    }

    /** One READY message for the email, with one copy for each address given. */
    async function expectOneMessage(emailId: string, to: string[]) {
      const messages = await messagesOf(emailId);
      expect(messages).toHaveLength(1);
      expect(messages[0].status).toBe("READY");
      expect(messages[0].mailboxItems.map((item) => item.account.emailAddress).sort()).toEqual([...to].sort());
      return messages[0];
    }

    /** Every stored file is named by a row: nothing was left behind by a loser. */
    async function expectNoOrphans() {
      const keys = new Set(
        (await prisma.storageObject.findMany({ select: { bucket: true, objectKey: true } })).map(
          (object) => `${object.bucket.replace("resilience-", "")}/${object.objectKey}`,
        ),
      );
      for (const key of state.objects.keys()) expect(keys.has(key)).toBe(true);
    }

    /** Runs every attempt; a loser may only be told to try again later. */
    async function race(attempts: Array<() => Promise<unknown>>) {
      const results = await Promise.allSettled(attempts.map((attempt) => attempt()));
      for (const result of results) {
        if (result.status === "rejected") {
          expect(result.reason).toBeInstanceOf(WorkerJobError);
          expect((result.reason as WorkerJobError).category).toBe("TRANSIENT");
        }
      }
      return results;
    }

    it("recovers ten emails missed in a webhook outage with catch-up, once, and the late webhooks change nothing", async () => {
      // The webhook is down: the provider keeps the mail, nobody hears of it.
      const emails = Array.from({ length: 10 }, (_, index) => id(`outage-${index}`));
      for (const emailId of emails) deliver(emailId, [addresses[0]]);
      expect(await prisma.inboundReceipt.count({ where: { providerEmailId: { in: emails.flatMap(idsOf) } } })).toBe(0);

      const first = await catchUpReceivedMail(ctx, { domainId });
      const second = await catchUpReceivedMail(ctx, { domainId });
      const third = await catchUpReceivedMail(ctx, { domainId });
      expect(first[0], JSON.stringify(first)).toMatchObject({ imported: 10, failed: 0 });
      expect(second[0]?.imported ?? 0).toBe(0);
      expect(third[0]?.imported ?? 0).toBe(0);
      for (const emailId of emails) await expectOneMessage(emailId, [addresses[0]]);
      expect(
        await prisma.inboundReceipt.count({
          where: { providerEmailId: { in: emails.flatMap(idsOf) }, source: "reconciliation", status: "completed" },
        }),
      ).toBe(10);

      // The webhook comes back and the provider delivers its backlog late.
      for (const emailId of emails) {
        for (const notice of signedNotices(emailId)) {
          const answer = await post(notice);
          expect(answer.status).toBe(200);
          expect(answer.body).toMatchObject({ duplicate: true });
        }
      }
      expect(await prisma.inboundReceipt.count({ where: { providerEmailId: { in: emails.flatMap(idsOf) } } })).toBe(10);
      for (const emailId of emails) await expectOneMessage(emailId, [addresses[0]]);
      await expectNoOrphans();
    });

    it("stores a named recipient, as a reply has one, as its address with the name beside it", async () => {
      const emailId = id("named");
      const to = [`BA Tools <${addresses[0]}>`, '"Hopper, Grace" <Grace@example.net>', "plain@example.net"];
      deliver(emailId, [addresses[0]], "Hello.", to);
      expect((await catchUpReceivedMail(ctx, { domainId }))[0]).toMatchObject({ imported: 1, failed: 0 });
      const message = await expectOneMessage(emailId, [addresses[0]]);
      const stored = await prisma.messageRecipient.findMany({
        where: { messageId: message.id, type: "TO" },
        orderBy: { ordinal: "asc" },
        select: { address: true, normalizedAddress: true, displayName: true },
      });
      expect(stored).toEqual([
        { address: addresses[0], normalizedAddress: addresses[0], displayName: "BA Tools" },
        { address: "Grace@example.net", normalizedAddress: "grace@example.net", displayName: "Hopper, Grace" },
        { address: "plain@example.net", normalizedAddress: "plain@example.net", displayName: null },
      ]);
    });

    it("takes duplicate webhooks arriving at the same moment as one receipt and one job", async () => {
      const emailId = id("dup-race");
      deliver(emailId, [addresses[0]]);
      const [notice] = signedNotices(emailId);
      const answers = await Promise.all(Array.from({ length: 6 }, () => post(notice)));
      expect(answers.every((answer) => answer.status === 200)).toBe(true);
      expect(answers.filter((answer) => answer.body.duplicate === false)).toHaveLength(1);
      const receipts = await prisma.inboundReceipt.findMany({ where: { providerEmailId: { in: idsOf(emailId) } } });
      expect(receipts).toHaveLength(1);
      expect(await prisma.outboxEvent.count({ where: { idempotencyKey: `inbound-receipt:${receipts[0].id}` } })).toBe(1);
      await processReceiptOf(idsOf(emailId)[0]);
      await expectOneMessage(emailId, [addresses[0]]);
    });

    it("lets only one of several workers racing for a receipt store and commit it", async () => {
      const emailId = id("worker-race");
      deliver(emailId, [addresses[0], addresses[1]]);
      for (const notice of signedNotices(emailId)) await post(notice);
      const attempts = idsOf(emailId).flatMap((providerMessageId) =>
        Array.from({ length: 3 }, () => () => processReceiptOf(providerMessageId)),
      );
      await race(attempts);
      // A loser comes back later, when the winner is done: nothing changes.
      for (const providerMessageId of idsOf(emailId)) await processReceiptOf(providerMessageId).catch(() => {});
      await expectOneMessage(emailId, [addresses[0], addresses[1]]);
      await expectNoOrphans();
    });

    it("imports once when the webhook's worker and a catch-up pass race", async () => {
      const emailId = id("catch-up-race");
      deliver(emailId, [addresses[2]]);
      for (const notice of signedNotices(emailId)) await post(notice);
      await race([
        () => processReceiptOf(idsOf(emailId)[0]),
        () => catchUpReceivedMail(ctx, { domainId }),
        () => catchUpReceivedMail(ctx, { domainId }),
      ]);
      await catchUpReceivedMail(ctx, { domainId });
      await expectOneMessage(emailId, [addresses[2]]);
      await expectNoOrphans();
    });

    it("delivers one email to every address it names, even as per-recipient copies arriving together", async () => {
      const emailId = id("many");
      // One address with no mailbox: nothing is kept for it.
      const to = [...addresses, `nobody@${domainName}`];
      const copies = deliver(emailId, to);
      expect(copies.length).toBe(harness.provider === "cloudflare" ? to.length : 1);
      await Promise.all(signedNotices(emailId).map((notice) => post(notice)));
      // The copy for the address with no mailbox was never taken in.
      const taken = (
        await prisma.inboundReceipt.findMany({
          where: { provider: harness.provider, providerEmailId: { in: idsOf(emailId) } },
          select: { providerEmailId: true },
        })
      ).map((receipt) => receipt.providerEmailId);
      expect(taken).toHaveLength(harness.provider === "cloudflare" ? addresses.length : 1);
      await race(taken.map((providerMessageId) => () => processReceiptOf(providerMessageId)));
      // Copies that had to wait for the first to commit join it now.
      for (const providerMessageId of taken) await processReceiptOf(providerMessageId).catch(() => {});
      for (const providerMessageId of taken) await processReceiptOf(providerMessageId).catch(() => {});
      const message = await expectOneMessage(emailId, addresses);
      expect(message.storageObjects.filter((object) => object.kind === "RAW_SOURCE")).toHaveLength(1);
      await expectNoOrphans();
    });

    it("keeps mail invisible through storage failures and a provider timeout, then racing retries import it once", async () => {
      const emailId = id("flaky");
      deliver(emailId, [addresses[0], addresses[1]]);
      for (const notice of signedNotices(emailId)) await post(notice);
      const [providerMessageId] = idsOf(emailId);

      state.failPuts = 1;
      const storage = await processReceiptOf(providerMessageId).catch((error: unknown) => error);
      expect((storage as WorkerJobError).category).toBe("TRANSIENT");
      harness.failNextFetch("timeout");
      const timeout = await processReceiptOf(providerMessageId).catch((error: unknown) => error);
      expect((timeout as WorkerJobError).category).toBe("TRANSIENT");
      expect(await prisma.mailboxItem.count({ where: { message: { providerMessageId } } })).toBe(0);

      await race(Array.from({ length: 4 }, () => () => processReceiptOf(providerMessageId)));
      for (const other of idsOf(emailId)) await processReceiptOf(other).catch(() => {});
      await expectOneMessage(emailId, [addresses[0], addresses[1]]);
      await expectNoOrphans();
    });
  },
);
