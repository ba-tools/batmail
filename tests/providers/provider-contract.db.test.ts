/**
 * The provider contract suite, run against a
 * throwaway loopback Postgres by the guarded migration validation. Every
 * receiving provider passes the same cases through the real webhook route,
 * worker handler, pipeline and adapter: duplicate events, out-of-order
 * events, provider timeout, the worker dying between storing and
 * committing, and messages up to the provider's size limit with
 * attachments. Storage and the provider's side are in memory.
 */
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createResendHarness } from "./support/resend-harness";
import { createCloudflareHarness } from "./support/cloudflare-harness";
import type { Delivery, ReceivingHarness } from "./support/receiving-harness";
import { buildRawEmail, rawEmailOfSize } from "./support/mime";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const state = vi.hoisted(() => ({
  objects: new Map<string, Uint8Array>(),
  puts: [] as string[],
  failNextPut: false,
  harness: null as ReceivingHarness | null,
}));

// In-memory mail storage; the real module needs S3 settings at import.
vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `contract-${bucket}`,
  async putMailObject(input: { bucket: string; key: string; bytes: Uint8Array }) {
    if (state.failNextPut) {
      state.failNextPut = false;
      throw new Error("storage unavailable");
    }
    state.puts.push(`${input.bucket}/${input.key}`);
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
  ...(await importOriginal<
    typeof import("@/modules/attachments/infrastructure/attachment-security")
  >()),
  createConfiguredAttachmentScanner: () => ({
    scan: async () => ({ status: "CLEAN" as const, detailCode: null }),
  }),
}));

// The connection's stored key is still decrypted for real; only the network
// side of the adapter is the harness.
vi.mock("@/platform/email-providers/registry", async (importOriginal) => {
  const original = await importOriginal<
    typeof import("@/platform/email-providers/registry")
  >();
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
import { ingestInboundEmail } from "@/modules/inbound/infrastructure/inbound-pipeline";
import { handleProviderWebhook } from "@/modules/inbound/infrastructure/provider-webhook";
import { reconcileStoredDeliveryEvents } from "@/modules/outbound/infrastructure/delivery-events";
import { requestPermanentPurge, trashMailboxItem } from "@/modules/mailbox/infrastructure/mailbox-service";
import { listProviderConnections } from "@/modules/providers/infrastructure/provider-connections";
import {
  credentialPurposeFor,
  webhookSecretPurposeFor,
} from "@/platform/email-providers/registry";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { testContext } from "../support/context";

const ctx = testContext();

const harnesses: Array<() => ReceivingHarness> = [createResendHarness, createCloudflareHarness];

function sha256(bytes: Uint8Array) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function id(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}

describe.each(harnesses.map((make) => [make().provider, make] as const))(
  "%s passes the provider contract",
  (_provider, makeHarness) => {
    const harness = makeHarness();
    const run = crypto.randomBytes(4).toString("hex");
    const providerKey = `contract_key_${run}_do_not_leak`;
    const webhookSecret = harness.newWebhookSecret();
    const logged: string[] = [];
    const responses: string[] = [];
    let connectionId = "";
    let domainId = "";
    let one = "";
    let two = "";
    let first = "";

    beforeAll(async () => {
      state.harness = harness;
      for (const method of ["error", "warn", "log", "info"] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          logged.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
        });
      }
      const connection = await prisma.$transaction(async (transaction) => {
        const created = await transaction.providerConnection.create({
          data: {
            provider: harness.provider,
            name: `Contract ${run}`,
            isDefault: true,
            capabilities: ["receiving", "sending", "domain_setup"],
            checkedAt: new Date(),
          },
        });
        const vaultItemId = await createVaultItem(transaction, ctx, {
          purpose: credentialPurposeFor(harness.provider),
          plaintext: providerKey,
        });
        await transaction.providerConnectionCredential.create({
          data: { connectionId: created.id, vaultItemId, verifiedAt: new Date() },
        });
        return created;
      });
      connectionId = connection.id;
      const domainName = `${run}.contract.example`;
      const domain = await prisma.domain.create({
        data: {
          name: domainName,
          receivingConnectionId: connectionId,
          sendingConnectionId: connectionId,
          receivingEnabled: true,
          sendingEnabled: true,
          verified: true,
          verificationStatus: "VERIFIED",
        },
      });
      domainId = domain.id;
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
      one = `one@${domainName}`;
      two = `two@${domainName}`;
      const accounts = await Promise.all(
        [one, two].map((emailAddress) =>
          prisma.account.create({ data: { domainId, emailAddress } }),
        ),
      );
      first = accounts[0].id;
    });

    beforeEach(() => {
      state.harness = harness;
      vi.stubGlobal("fetch", harness.fetch);
    });

    afterAll(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    async function post(signed: { body: string; headers: Record<string, string> }) {
      const response = await handleProviderWebhook(
        ctx, new NextRequest(`https://hooks.contract.example/api/webhooks/${harness.provider}/${domainId}`, {
          method: "POST",
          body: signed.body,
          headers: signed.headers,
        }),
        harness.provider,
        domainId,
      );
      const text = await response.text();
      responses.push(text);
      return { status: response.status, body: text ? JSON.parse(text) : null };
    }

    // Tests name an email; the provider may hand it over as several
    // provider messages (Cloudflare: one per recipient).
    const deliveries = new Map<string, Delivery[]>();
    function deliver(email: { providerMessageId: string; raw: Uint8Array; recipients: string[] }) {
      const made = harness.deliver(email);
      deliveries.set(email.providerMessageId, made);
      return made;
    }
    function idsOf(emailId: string) {
      return (deliveries.get(emailId) ?? [{ providerMessageId: emailId, recipients: [] }]).map(
        (delivery) => delivery.providerMessageId,
      );
    }

    async function announce(emailId: string, recipients = [one, two], eventId = id("evt")) {
      const answers = [];
      for (const delivery of deliveries.get(emailId) ?? []) {
        const to = delivery.recipients.filter((address) => recipients.includes(address));
        if (to.length === 0) continue;
        answers.push(
          await post(
            harness.signInbound(
              {
                eventId: harness.distinctEventIds ? eventId : delivery.providerMessageId,
                providerMessageId: delivery.providerMessageId,
                recipients: to,
              },
              webhookSecret,
            ),
          ),
        );
      }
      return answers[0];
    }

    async function receiptOf(emailId: string) {
      return prisma.inboundReceipt.findFirstOrThrow({
        where: { providerEmailId: idsOf(emailId)[0] },
      });
    }

    async function processReceipt(emailId: string) {
      for (const providerMessageId of idsOf(emailId)) {
        await processOne(providerMessageId);
      }
    }

    async function processOne(providerMessageId: string) {
      const receipt = await prisma.inboundReceipt.findFirstOrThrow({
        where: { providerEmailId: providerMessageId },
        select: { id: true },
      });
      await handleWorkerJob(ctx, {
        id: crypto.randomUUID(),
        correlationId: crypto.randomUUID(),
        queue: "inbound",
        type: "mail.process_inbound_receipt",
        payload: { receiptId: receipt.id },
        attemptCount: 1,
        maxAttempts: 8,
        idempotencyKey: `contract:${receipt.id}`,
        leaseOwner: "contract",
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
    }

    async function visible(emailId: string) {
      return prisma.message.findMany({
        where: { provider: harness.provider, providerMessageId: { in: idsOf(emailId) } },
        include: {
          mailboxItems: true,
          attachments: { include: { storageObject: true } },
          storageObjects: true,
        },
      });
    }

    function email(providerMessageId: string, extra: Partial<Parameters<typeof buildRawEmail>[0]> = {}) {
      return {
        from: "Ada Lovelace <ada@example.net>",
        to: [one, two],
        subject: `Contract ${providerMessageId}`,
        messageId: `<${providerMessageId}@example.net>`,
        text: "Hello from the contract suite.",
        ...extra,
      };
    }

    it("makes a received email visible once in every addressed mailbox, original kept", async () => {
      const providerMessageId = id("basic");
      const attachment = new TextEncoder().encode("%PDF-1.7 contract attachment");
      const raw = buildRawEmail(
        email(providerMessageId, {
          html: "<p>Hello <img src=\"cid:logo@contract\"></p>",
          attachments: [
            { filename: "notes.pdf", contentType: "application/pdf", bytes: attachment },
            {
              filename: "logo.png",
              contentType: "image/png",
              bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
              contentId: "logo@contract",
              inline: true,
            },
          ],
        }),
      );
      deliver({ providerMessageId, raw, recipients: [one, two] });
      expect((await announce(providerMessageId)).body).toMatchObject({ queued: true });

      // Nothing is visible until the worker commits.
      expect(
        await prisma.mailboxItem.count({
          where: { message: { providerMessageId: { in: idsOf(providerMessageId) } } },
        }),
      ).toBe(0);
      await processReceipt(providerMessageId);

      // One message, however many copies the provider handed over.
      const messages = await visible(providerMessageId);
      expect(messages).toHaveLength(1);
      const [message] = messages;
      expect(message.status).toBe("READY");
      expect(message.mailboxItems.map((item) => item.folder)).toEqual(["INBOX", "INBOX"]);
      expect(message.fromAddress).toBe("Ada Lovelace <ada@example.net>");
      const rawObject = message.storageObjects.find((object) => object.kind === "RAW_SOURCE")!;
      expect(rawObject.state).toBe("AVAILABLE");
      expect(rawObject.sha256).toBe(sha256(raw));
      expect(sha256(state.objects.get(`bodies/${rawObject.objectKey}`)!)).toBe(sha256(raw));
      const pdf = message.attachments.find((item) => item.filename === "notes.pdf")!;
      expect(pdf.partOrdinal).toBe(0);
      expect(pdf.sha256).toBe(sha256(attachment));
      expect(pdf.scanStatus).toBe("CLEAN");
      // Inline images show without a remote load.
      const html = message.storageObjects.find((object) => object.kind === "HTML_BODY")!;
      expect(new TextDecoder().decode(state.objects.get(`bodies/${html.objectKey}`))).toContain(
        "data:image/png;base64,",
      );
    });

    it("turns duplicate events and a catch-up pass into one message", async () => {
      const providerMessageId = id("dup");
      deliver({ providerMessageId, raw: buildRawEmail(email(providerMessageId)), recipients: [one] });
      const signed = harness.signInbound(
        { eventId: harness.distinctEventIds ? id("evt") : idsOf(providerMessageId)[0], providerMessageId: idsOf(providerMessageId)[0], recipients: [one] },
        webhookSecret,
      );
      const answers = [await post(signed), await post(signed), await post(signed)];
      expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
      expect(answers.slice(1).every((answer) => answer.body.duplicate)).toBe(true);
      // The provider retried with a new event id for the same email.
      expect((await announce(providerMessageId, [one])).body.duplicate).toBe(true);

      await processReceipt(providerMessageId);
      await processReceipt(providerMessageId);
      const [result] = await catchUpReceivedMail(ctx, { domainId });
      expect(result.failed).toBe(0);

      const messages = await visible(providerMessageId);
      expect(messages).toHaveLength(1);
      expect(messages[0].mailboxItems).toHaveLength(1);
      expect(
        await prisma.inboundReceipt.count({ where: { providerEmailId: { in: idsOf(providerMessageId) } } }),
      ).toBe(1);
      expect(
        await prisma.job.count({
          where: { type: "push.notify_new_mail", payload: { equals: { messageId: messages[0].id } } },
        }),
      ).toBe(1);
    });

    it.skipIf(!harness.distinctEventIds)("refuses a reused event id that names a different email", async () => {
      const eventId = id("evt");
      const firstId = id("reuse-a");
      const secondId = id("reuse-b");
      deliver({ providerMessageId: firstId, raw: buildRawEmail(email(firstId)), recipients: [one] });
      expect((await post(harness.signInbound({ eventId, providerMessageId: idsOf(firstId)[0], recipients: [one] }, webhookSecret))).status).toBe(200);
      const reused = await post(harness.signInbound({ eventId, providerMessageId: secondId, recipients: [one] }, webhookSecret));
      expect(reused.status).toBe(503);
      expect(await prisma.inboundReceipt.count({ where: { providerEmailId: secondId } })).toBe(0);
    });

    it("rejects unsigned, mis-signed and replayed notifications and stores nothing", async () => {
      const providerMessageId = id("unsigned");
      const good = harness.signInbound({ eventId: id("evt"), providerMessageId, recipients: [one] }, webhookSecret);
      const forged = harness.signInbound({ eventId: id("evt"), providerMessageId, recipients: [one] }, harness.newWebhookSecret());
      const stale = harness.signInbound(
        { eventId: id("evt"), providerMessageId, recipients: [one] },
        webhookSecret,
        new Date(Date.now() - 60 * 60 * 1000),
      );
      expect((await post({ body: good.body, headers: { "content-type": "application/json" } })).status).toBe(401);
      expect((await post(forged)).status).toBe(401);
      expect((await post(stale)).status).toBe(401);
      expect(await prisma.inboundReceipt.count({ where: { providerEmailId: providerMessageId } })).toBe(0);
    });

    it("handles out-of-order inbound events: a reply processed before its parent", async () => {
      const parentId = id("parent");
      const replyId = id("reply");
      deliver({ providerMessageId: parentId, raw: buildRawEmail(email(parentId)), recipients: [one] });
      deliver({
        providerMessageId: replyId,
        raw: buildRawEmail(email(replyId, { inReplyTo: `<${parentId}@example.net>` })),
        recipients: [one],
      });
      await announce(replyId, [one]);
      await announce(parentId, [one]);
      await processReceipt(replyId);
      await processReceipt(parentId);
      const [reply] = await visible(replyId);
      const [parent] = await visible(parentId);
      expect(reply.status).toBe("READY");
      expect(parent.status).toBe("READY");
      expect(reply.inReplyTo).toBe(`<${parentId}@example.net>`);
      // Exact RFC ids only: no guessing a thread that didn't exist yet.
      expect(reply.threadId).not.toBe(parent.threadId);
    });

    it.skipIf(!harness.signDelivery)("handles out-of-order delivery events: early, late and older events", async () => {
      const providerMessageId = id("sent");
      const thread = await prisma.thread.create({ data: {} });
      const message = await prisma.message.create({
        data: {
          threadId: thread.id,
          sendingAccountId: first,
          direction: "OUTBOUND",
          status: "READY",
          readyAt: new Date(),
          provider: harness.provider,
          fromAddress: one,
          subject: "Contract send",
        },
      });
      const attempt = await prisma.deliveryAttempt.create({
        data: {
          messageId: message.id,
          attemptNumber: 1,
          status: "SENDING",
          provider: harness.provider,
          connectionId,
          providerIdempotencyKey: id("idem"),
          requestHash: "a".repeat(64),
        },
      });
      const now = Date.now();
      // Delivered arrives before the send was even recorded as accepted.
      const early = await post(
        harness.signDelivery!(
          { eventId: id("evt"), providerMessageId, status: "DELIVERED", occurredAt: new Date(now) },
          webhookSecret,
        ),
      );
      expect(early.body).toMatchObject({ matched: false });
      await prisma.$transaction(async (transaction) => {
        await transaction.deliveryAttempt.update({
          where: { id: attempt.id },
          data: { status: "ACCEPTED", providerMessageId, acceptedAt: new Date(now - 5_000) },
        });
        await reconcileStoredDeliveryEvents(transaction, ctx, {
          provider: harness.provider,
          deliveryAttemptId: attempt.id,
          providerMessageId,
        });
      });
      expect((await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).status).toBe("DELIVERED");

      // An older "sent" arriving late never moves it back.
      await post(
        harness.signDelivery!(
          { eventId: id("evt"), providerMessageId, status: "ACCEPTED", occurredAt: new Date(now - 4_000) },
          webhookSecret,
        ),
      );
      expect((await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).status).toBe("DELIVERED");

      // A newer bounce does.
      await post(
        harness.signDelivery!(
          { eventId: id("evt"), providerMessageId, status: "BOUNCED", occurredAt: new Date(now + 5_000) },
          webhookSecret,
        ),
      );
      expect((await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).status).toBe("BOUNCED");
    });

    it("keeps mail invisible through a provider timeout, then imports it once with no orphans", async () => {
      const providerMessageId = id("timeout");
      const raw = buildRawEmail(
        email(providerMessageId, {
          attachments: [{ filename: "a.txt", contentType: "text/plain", bytes: new TextEncoder().encode("a") }],
        }),
      );
      deliver({ providerMessageId, raw, recipients: [one, two] });
      await announce(providerMessageId);

      for (const kind of ["timeout", "error"] as const) {
        harness.failNextFetch(kind);
        const failure = await processReceipt(providerMessageId).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(WorkerJobError);
        expect((failure as WorkerJobError).category).toBe("TRANSIENT");
        const receipt = await receiptOf(providerMessageId);
        expect(receipt.status).toBe("failed");
        expect(
          await prisma.mailboxItem.count({
            where: { message: { providerMessageId: { in: idsOf(providerMessageId) } } },
          }),
        ).toBe(0);
      }

      const putsBefore = state.puts.length;
      await processReceipt(providerMessageId);
      const messages = await visible(providerMessageId);
      expect(messages).toHaveLength(1);
      expect(messages[0].mailboxItems).toHaveLength(2);
      // The raw original and one attachment (no HTML part), each written once.
      expect(messages[0].storageObjects).toHaveLength(2);
      expect(state.puts.length - putsBefore).toBe(2);
    });

    it("survives the worker dying between storing and committing", async () => {
      const providerMessageId = id("crash");
      const bytes = new TextEncoder().encode("attachment that must not be stored twice");
      const raw = buildRawEmail(
        email(providerMessageId, {
          attachments: [{ filename: "keep.txt", contentType: "text/plain", bytes }],
        }),
      );
      deliver({ providerMessageId, raw, recipients: [one, two] });
      await announce(providerMessageId);
      const receipt = await receiptOf(providerMessageId);
      const firstCopy = idsOf(providerMessageId)[0];

      const crash = await ingestInboundEmail(ctx, {
        domainId,
        connectionId,
        provider: harness.provider,
        providerMessageId: firstCopy,
        source: "webhook",
        notice: { providerMessageId: firstCopy, recipients: [] },
        receiving: harness.receiving,
        boundaryHooks: {
          afterObjectsStored: () => {
            throw new Error("worker killed");
          },
        },
      }).catch((error: unknown) => error);
      expect(crash).toBeInstanceOf(Error);
      // A real death leaves the lease in place instead of a failed status.
      await prisma.inboundReceipt.update({
        where: { id: receipt.id },
        data: { status: "processing", leaseExpiresAt: new Date(Date.now() + 60_000) },
      });

      const [staged] = await visible(providerMessageId);
      expect(staged.status).toBe("STAGING");
      expect(staged.mailboxItems).toHaveLength(0);
      expect(staged.storageObjects.every((object) => object.state === "AVAILABLE")).toBe(true);
      const stagedKeys = staged.storageObjects.map((object) => object.objectKey).sort();
      // Acknowledged only after the commit: the provider still holds it.
      expect(harness.holds(firstCopy)).toBe(true);

      // Another worker can't take it while the dead one's lease runs.
      const busy = await processReceipt(providerMessageId).catch((error: unknown) => error);
      expect((busy as WorkerJobError).code).toBe("INGESTION_ALREADY_PROCESSING");

      await prisma.inboundReceipt.update({
        where: { id: receipt.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1_000) },
      });
      await processReceipt(providerMessageId);

      const messages = await visible(providerMessageId);
      expect(messages).toHaveLength(1);
      expect(messages[0].status).toBe("READY");
      expect(messages[0].mailboxItems).toHaveLength(2);
      expect(messages[0].storageObjects.map((object) => object.objectKey).sort()).toEqual(stagedKeys);
      expect(messages[0].attachments).toHaveLength(1);
      expect(messages[0].attachments[0].sha256).toBe(sha256(bytes));
      // Now the drop box lets go of it.
      expect(harness.holds(firstCopy)).toBe(!harness.acknowledgeRemoves);
    });

    it("rides out a storage failure, and refuses a retry whose original changed", async () => {
      const steadyId = id("storage");
      const raw = buildRawEmail(email(steadyId));
      deliver({ providerMessageId: steadyId, raw, recipients: [one] });
      await announce(steadyId, [one]);
      state.failNextPut = true;
      const failure = await processReceipt(steadyId).catch((error: unknown) => error);
      expect((failure as WorkerJobError).category).toBe("TRANSIENT");
      expect((await visible(steadyId))[0].status).toBe("STAGING");
      await processReceipt(steadyId);
      expect((await visible(steadyId))[0].status).toBe("READY");

      // The provider hands back different bytes on the retry: the rows
      // parsed from the first copy are never paired with them.
      const changedId = id("changed");
      deliver({ providerMessageId: changedId, raw: buildRawEmail(email(changedId)), recipients: [one] });
      await announce(changedId, [one]);
      state.failNextPut = true;
      await processReceipt(changedId).catch(() => {});
      deliver({
        providerMessageId: changedId,
        raw: buildRawEmail(email(changedId, { text: "Something else entirely." })),
        recipients: [one],
      });
      const refused = await processReceipt(changedId).catch((error: unknown) => error);
      expect((refused as WorkerJobError).category).toBe("PERMANENT");
      expect((refused as WorkerJobError).code).toBe("RAW_SOURCE_CHANGED");
      expect((await visible(changedId))[0].mailboxItems).toHaveLength(0);
    });

    // Mail left staged with Resend-shaped rows came only through Resend.
    it.skipIf(harness.provider !== "resend").each([
      "raw manifest without a checksum",
      "no raw manifest",
      "raw already stored",
    ])(
      "finishes mail left staged with Resend-shaped rows (%s), once and without orphans",
      async (shape) => {
        const providerMessageId = id("legacy");
        const pdf = new TextEncoder().encode("%PDF-1.4 legacy staged attachment");
        const raw = buildRawEmail(
          email(providerMessageId, {
            attachments: [{ filename: "notes.pdf", contentType: "application/pdf", bytes: pdf }],
          }),
        );
        deliver({ providerMessageId, raw, recipients: [one, two] });
        // What a crash left behind: the message with Resend-shaped rows,
        // nothing visible.
        const thread = await prisma.thread.create({ data: {} });
        const messageId = crypto.randomUUID();
        const attachmentId = crypto.randomUUID();
        await prisma.message.create({
          data: {
            id: messageId,
            threadId: thread.id,
            direction: "INBOUND",
            status: "STAGING",
            provider: harness.provider,
            providerMessageId,
            fromAddress: "ada@example.net",
            subject: "Legacy",
          },
        });
        await prisma.messageAttachment.create({
          data: {
            id: attachmentId,
            messageId,
            providerAttachmentId: "resend-attachment-1",
            filename: "notes.pdf",
            declaredContentType: "application/pdf",
            sizeBytes: BigInt(pdf.byteLength),
            disposition: "ATTACHMENT",
          },
        });
        const rawKey = `messages/${messageId}/raw.eml`;
        if (shape !== "no raw manifest") {
          await prisma.storageObject.create({
            data: {
              messageId,
              kind: "RAW_SOURCE",
              bucket: "contract-bodies",
              objectKey: rawKey,
              ...(shape === "raw already stored"
                ? { state: "AVAILABLE", sha256: sha256(raw), sizeBytes: BigInt(raw.byteLength) }
                : {}),
            },
          });
          if (shape === "raw already stored") state.objects.set(`bodies/${rawKey}`, raw);
        }
        await prisma.storageObject.create({
          data: {
            messageId,
            attachmentId,
            kind: "ATTACHMENT",
            bucket: "contract-attachments",
            objectKey: `messages/${messageId}/attachments/${attachmentId}`,
          },
        });
        await prisma.inboundReceipt.create({
          data: {
            domainId,
            connectionId,
            provider: harness.provider,
            providerEmailId: providerMessageId,
            source: "webhook",
            status: "failed",
            messageId,
          },
        });

        await processReceipt(providerMessageId);

        const messages = await visible(providerMessageId);
        expect(messages).toHaveLength(1);
        const [message] = messages;
        expect(message.id).toBe(messageId);
        expect(message.status).toBe("READY");
        expect(message.mailboxItems).toHaveLength(2);
        expect(message.attachments).toHaveLength(1);
        expect(message.attachments[0]).toMatchObject({ id: attachmentId, partOrdinal: 0, sha256: sha256(pdf) });
        const objects = message.storageObjects;
        expect(objects.filter((object) => object.kind === "RAW_SOURCE")).toHaveLength(1);
        expect(objects.find((object) => object.kind === "RAW_SOURCE")!.sha256).toBe(sha256(raw));
        expect(objects.every((object) => object.state === "AVAILABLE")).toBe(true);
        expect(sha256(state.objects.get(`bodies/${rawKey}`)!)).toBe(sha256(raw));
      },
    );

    it("takes a message at exactly the provider's size limit, with attachments, and refuses one byte more", async () => {
      const providerMessageId = id("limit");
      // Two attachments that, base64-encoded, fill most of the limit.
      const big = crypto.randomBytes(Math.floor(harness.maxRawBytes * 0.3));
      const second = crypto.randomBytes(Math.floor(harness.maxRawBytes * 0.35));
      const shape = email(providerMessageId, {
        attachments: [
          { filename: "big.bin", contentType: "application/octet-stream", bytes: big },
          { filename: "second.bin", contentType: "application/octet-stream", bytes: second },
        ],
      });
      const raw = rawEmailOfSize(shape, harness.maxRawBytes);
      deliver({ providerMessageId, raw, recipients: [one] });
      await announce(providerMessageId, [one]);
      await processReceipt(providerMessageId);
      const [message] = await visible(providerMessageId);
      expect(message.status).toBe("READY");
      expect(message.storageObjects.find((object) => object.kind === "RAW_SOURCE")!.sizeBytes).toBe(
        BigInt(harness.maxRawBytes),
      );
      expect(message.attachments.map((item) => item.sha256).sort()).toEqual(
        [sha256(big), sha256(second)].sort(),
      );

      const overId = id("over");
      deliver({
        providerMessageId: overId,
        raw: rawEmailOfSize({ ...shape, messageId: `<${overId}@example.net>` }, harness.maxRawBytes + 1),
        recipients: [one],
      });
      await announce(overId, [one]);
      const refused = await processReceipt(overId).catch((error: unknown) => error);
      expect((refused as WorkerJobError).category).toBe("PERMANENT");
      expect((refused as WorkerJobError).code).toBe("RAW_SOURCE_TOO_LARGE");
      expect(await visible(overId)).toHaveLength(0);
    });

    it("keeps an email nobody can take yet, and imports it once the address is back", async () => {
      const providerMessageId = id("unmatched");
      const raw = buildRawEmail(email(providerMessageId, { to: [two] }));
      deliver({ providerMessageId, raw, recipients: [two] });
      await announce(providerMessageId, [two]);
      // The address is turned off between the notice and the worker.
      await prisma.account.updateMany({ where: { emailAddress: two }, data: { isActive: false } });
      await processReceipt(providerMessageId);
      expect((await receiptOf(providerMessageId)).status).toBe("unmatched");
      expect(await visible(providerMessageId)).toHaveLength(0);
      // Not acknowledged: the provider still holds the only original.
      for (const copy of idsOf(providerMessageId)) expect(harness.holds(copy)).toBe(true);

      await prisma.account.updateMany({ where: { emailAddress: two }, data: { isActive: true } });
      await processReceipt(providerMessageId);
      const messages = await visible(providerMessageId);
      expect(messages).toHaveLength(1);
      expect(messages[0].storageObjects.find((object) => object.kind === "RAW_SOURCE")!.sha256).toBe(sha256(raw));
      for (const copy of idsOf(providerMessageId)) expect(harness.holds(copy)).toBe(!harness.acknowledgeRemoves);
    });

    it("finds older missed mail behind known leftovers whose delete failed", async () => {
      const olderId = id("older-missed");
      const newerId = id("newer-known");
      deliver({ providerMessageId: olderId, raw: buildRawEmail(email(olderId)), recipients: [one] });
      deliver({ providerMessageId: newerId, raw: buildRawEmail(email(newerId)), recipients: [one] });
      // The newer one arrives; cleaning up after it fails.
      await announce(newerId, [one]);
      harness.failDeletes(true);
      await processReceipt(newerId);
      // The older one's notice never came; catch-up must reach it anyway,
      // on every pass. (Earlier tests left broken mail behind on purpose, so
      // only these two are counted.)
      await catchUpReceivedMail(ctx, { domainId });
      await catchUpReceivedMail(ctx, { domainId });
      harness.failDeletes(false);
      expect(await visible(olderId)).toHaveLength(1);
      expect(await visible(newerId)).toHaveLength(1);
      // Once deletes work again, the leftover is tidied.
      await catchUpReceivedMail(ctx, { domainId });
      for (const copy of idsOf(newerId)) expect(harness.holds(copy)).toBe(!harness.acknowledgeRemoves);
    });

    it.skipIf(!harness.receiving.noticePerRecipient)(
      "never joins a recipient copy to a message being purged",
      async () => {
        const providerMessageId = id("purge-race");
        const raw = buildRawEmail(email(providerMessageId));
        const [firstCopy, secondCopy] = deliver({ providerMessageId, raw, recipients: [one, two] });
        await announce(providerMessageId);
        await processOne(firstCopy.providerMessageId);
        const [message] = await visible(providerMessageId);
        // The first recipient purges it before the second copy is processed.
        const item = message.mailboxItems[0];
        await trashMailboxItem(ctx, {
          messageId: message.id,
          accountId: item.accountId,
        });
        await requestPermanentPurge(ctx, {
          messageId: message.id,
          accountId: item.accountId,
        });
        await processOne(secondCopy.providerMessageId);
        const second = await prisma.message.findFirstOrThrow({
          where: { providerMessageId: secondCopy.providerMessageId },
          include: { mailboxItems: true, storageObjects: true },
        });
        expect(second.id).not.toBe(message.id);
        expect(second.status).toBe("READY");
        expect(second.mailboxItems).toHaveLength(1);
        expect(second.storageObjects.find((object) => object.kind === "RAW_SOURCE")!.state).toBe("AVAILABLE");
        expect((await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).status).toBe("PURGE_PENDING");
      },
    );

    it.skipIf(!harness.receiving.noticePerRecipient)(
      "keeps content when a purge and a joining copy race, in either order",
      async () => {
        const providerMessageId = id("purge-lock");
        const raw = buildRawEmail(email(providerMessageId));
        const [firstCopy, secondCopy] = deliver({ providerMessageId, raw, recipients: [one, two] });
        await announce(providerMessageId);
        await processOne(firstCopy.providerMessageId);
        const [message] = await visible(providerMessageId);
        const item = message.mailboxItems[0];
        await trashMailboxItem(ctx, {
          messageId: message.id,
          accountId: item.accountId,
        });
        // Both wait on the message's reference lock, then go in any order.
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        let locked!: () => void;
        const isLocked = new Promise<void>((resolve) => (locked = resolve));
        const holder = prisma.$transaction(
          async (transaction) => {
            await transaction.$executeRaw`
              SELECT pg_advisory_xact_lock(hashtextextended(${`message-references:${message.id}`}, 0))
            `;
            locked();
            await held;
          },
          { timeout: 30_000 },
        );
        await isLocked;
        const purge = requestPermanentPurge(ctx, {
          messageId: message.id,
          accountId: item.accountId,
        }).catch((error: unknown) => error);
        const join = processOne(secondCopy.providerMessageId).catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 200));
        release();
        await holder;
        await Promise.all([purge, join]);
        // Whatever the order, the second recipient has readable mail.
        const mine = await prisma.mailboxItem.findFirstOrThrow({
          where: { accountId: { not: item.accountId }, message: { providerMessageId: { in: idsOf(providerMessageId) } } },
          include: { message: { include: { storageObjects: true } } },
        });
        expect(mine.message.status).toBe("READY");
        expect(mine.message.storageObjects.every((object) => object.state === "AVAILABLE")).toBe(true);
      },
    );

    it("puts no provider key or signing secret in any response, log or audit row", async () => {
      const views = JSON.stringify(await listProviderConnections(ctx));
      const audit = JSON.stringify(
        await prisma.auditEvent.findMany(),
      );
      const everything = [views, audit, ...responses, ...logged].join("\n");
      expect(audit.length).toBeGreaterThan(2);
      expect(everything).not.toContain(providerKey);
      expect(everything).not.toContain(webhookSecret);
      expect(everything).not.toContain(webhookSecret.replace(/^whsec_/, ""));
    });
  },
);
