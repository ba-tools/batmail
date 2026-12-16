/**
 * Amazon SES under the provider contract, on
 * the throwaway loopback Postgres of the guarded migration validation. SES
 * has no webhook: its notices wait in the domain's SQS queue, so the same
 * cases run through the real worker job, queue reader, pipeline and
 * adapter instead of the webhook route: duplicate and forged notices,
 * out-of-order mail and delivery events, provider timeout, the worker dying
 * between storing and committing, and messages up to SES's size limit with
 * attachments. Storage and AWS's side are in memory.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRawEmail, rawEmailOfSize } from "./support/mime";
import { createSesHarness, type SesHarness } from "./support/ses-harness";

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
  harness: null as SesHarness | null,
}));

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
  ...(await importOriginal<typeof import("@/modules/attachments/infrastructure/attachment-security")>()),
  createConfiguredAttachmentScanner: () => ({
    scan: async () => ({ status: "CLEAN" as const, detailCode: null }),
  }),
}));

// The stored key is decrypted for real; AWS's side is the harness.
vi.mock("@/platform/email-providers/registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/email-providers/registry")>();
  return {
    ...original,
    adapterFor(provider: string, secret: string) {
      const harness = state.harness!;
      if (provider !== "ses" || !secret) throw new Error("wrong adapter");
      return {
        provider: "ses",
        checkCredential: async () => ["receiving", "sending", "domain_setup"],
        receiving: harness.receiving,
        noticeQueue: harness.queue,
      };
    },
  };
});

import { prisma } from "@/platform/db/prisma";
import { handleWorkerJob } from "@/worker/handlers";
import { ingestInboundEmail } from "@/modules/inbound/infrastructure/inbound-pipeline";
import { deliverAttempt } from "@/modules/outbound/infrastructure/deliver-attempt";
import { reconcileStoredDeliveryEvents } from "@/modules/outbound/infrastructure/delivery-events";
import { listProviderConnections } from "@/modules/providers/infrastructure/provider-connections";
import { credentialPurposeFor } from "@/platform/email-providers/registry";
import { SES_MAX_RAW_BYTES, SesSending } from "@/platform/email-providers/ses/ses-adapter";
import { sesResourceName, serializeSesCredential } from "@/platform/email-providers/ses/ses-credential";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { testContext } from "../support/context";

const ctx = testContext();

const LEASE_MS = 5 * 60 * 1000;

function sha256(bytes: Uint8Array) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function id(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}

describe("Amazon SES passes the provider contract", () => {
  const run = crypto.randomBytes(4).toString("hex");
  const domainName = `${run}.ses-contract.example`;
  const harness = createSesHarness(domainName);
  const providerKey = serializeSesCredential(harness.credential);
  const logged: string[] = [];
  let connectionId = "";
  let domainId = "";
  let setupId = "";
  let first = "";
  const one = `one@${domainName}`;
  const two = `two@${domainName}`;

  beforeAll(async () => {
    state.harness = harness;
    for (const method of ["error", "warn", "log", "info"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
      });
    }
    connectionId = (
      await prisma.$transaction(async (transaction) => {
        const created = await transaction.providerConnection.create({
          data: {
            provider: "ses",
            name: `SES ${run}`,
            isDefault: true,
            capabilities: ["receiving", "sending", "domain_setup"],
            checkedAt: new Date(),
          },
        });
        const vaultItemId = await createVaultItem(transaction, ctx, {
          purpose: credentialPurposeFor("ses"),
          plaintext: providerKey,
        });
        await transaction.providerConnectionCredential.create({
          data: { connectionId: created.id, vaultItemId, verifiedAt: new Date() },
        });
        return created;
      })
    ).id;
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
    // A queue needs no signing secret: reading it takes the key.
    setupId = (
      await prisma.domainProviderSetup.create({
        data: {
          domainId,
          connectionId,
          provider: "ses",
          providerDomainId: domainName,
          verificationStatus: "VERIFIED",
          sendingEnabled: true,
          receivingEnabled: true,
          webhookId: sesResourceName(domainName),
          webhookStatus: "ENABLED",
        },
      })
    ).id;
    const accounts = await Promise.all(
      [one, two].map((emailAddress) => prisma.account.create({ data: { domainId, emailAddress } })),
    );
    first = accounts[0].id;
  });

  beforeEach(() => {
    state.harness = harness;
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  function job(type: "mail.read_notice_queue" | "mail.catch_up_domain") {
    return handleWorkerJob(ctx, {
      id: crypto.randomUUID(),
      correlationId: crypto.randomUUID(),
      queue: "maintenance",
      type,
      payload: { domainId },
      attemptCount: 1,
      maxAttempts: 8,
      idempotencyKey: `ses-contract:${crypto.randomUUID()}`,
      leaseOwner: "contract",
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
  }
  const readQueue = () => job("mail.read_notice_queue");

  async function visible(key: string) {
    return prisma.message.findMany({
      where: { provider: "ses", providerMessageId: key },
      include: { mailboxItems: true, attachments: true, storageObjects: true },
    });
  }

  function email(name: string, extra: Partial<Parameters<typeof buildRawEmail>[0]> = {}) {
    return {
      from: "Ada Lovelace <ada@example.net>",
      to: [one],
      subject: `SES contract ${name}`,
      messageId: `<${name}@example.net>`,
      text: "Hello from the SES contract suite.",
      ...extra,
    };
  }

  it("makes a received email visible once in every addressed mailbox, a Bcc one too, original kept", async () => {
    const name = id("basic");
    const attachment = new TextEncoder().encode("%PDF-1.7 SES attachment");
    // Two is Bcc'd: only SES's notice names it.
    const raw = buildRawEmail(
      email(name, { attachments: [{ filename: "notes.pdf", contentType: "application/pdf", bytes: attachment }] }),
    );
    const key = harness.deliver(raw, [one, two]);
    expect(await prisma.mailboxItem.count({ where: { message: { providerMessageId: key } } })).toBe(0);
    await readQueue();

    const [message, ...others] = await visible(key);
    expect(others).toHaveLength(0);
    expect(message.status).toBe("READY");
    expect(message.mailboxItems).toHaveLength(2);
    const rawObject = message.storageObjects.find((object) => object.kind === "RAW_SOURCE")!;
    expect(rawObject.sha256).toBe(sha256(raw));
    expect(message.attachments[0].sha256).toBe(sha256(attachment));
    // Collected: gone from the drop box and the queue.
    expect(harness.holds(key)).toBe(false);
    expect(harness.waiting()).toBe(0);
    const setup = await prisma.domainProviderSetup.findUniqueOrThrow({ where: { id: setupId } });
    expect(setup.webhookLastValidAt).not.toBeNull();
  });

  it("turns duplicate notices and a catch-up pass into one message", async () => {
    const name = id("dup");
    const key = harness.deliver(buildRawEmail(email(name)), [one]);
    // SNS delivers at least once.
    harness.announceAgain(key, [one]);
    harness.announceAgain(key, [one]);
    await readQueue();
    harness.announceAgain(key, [one]);
    await job("mail.catch_up_domain");

    const messages = await visible(key);
    expect(messages).toHaveLength(1);
    expect(messages[0].mailboxItems).toHaveLength(1);
    expect(await prisma.inboundReceipt.count({ where: { providerEmailId: key } })).toBe(1);
    expect(
      await prisma.job.count({
        where: { type: "push.notify_new_mail", payload: { equals: { messageId: messages[0].id } } },
      }),
    ).toBe(1);
    expect(harness.waiting()).toBe(0);
  });

  it("drops forged, altered and other topics' notices and stores nothing", async () => {
    const key = harness.deliver(buildRawEmail(email(id("forged"))), [one], { announce: false });
    harness.forge(key, [one]);
    await readQueue();
    expect(await prisma.inboundReceipt.count({ where: { providerEmailId: key } })).toBe(0);
    expect(await visible(key)).toHaveLength(0);
    // Dropped from the queue, never used; the email stays where SES put it.
    expect(harness.waiting()).toBe(0);
    expect(harness.holds(key)).toBe(true);
    expect(logged.join("\n")).toContain("INVALID_SIGNATURE");
    expect(logged.join("\n")).toContain("WRONG_TOPIC");
  });

  it("handles out-of-order inbound notices: a reply processed before its parent", async () => {
    const parentName = id("parent");
    const replyName = id("reply");
    const replyKey = harness.deliver(
      buildRawEmail(email(replyName, { inReplyTo: `<${parentName}@example.net>` })),
      [one],
    );
    const parentKey = harness.deliver(buildRawEmail(email(parentName)), [one]);
    await readQueue();
    const [reply] = await visible(replyKey);
    const [parent] = await visible(parentKey);
    expect(reply.status).toBe("READY");
    expect(parent.status).toBe("READY");
    expect(reply.threadId).not.toBe(parent.threadId);
  });

  it("threads replies to, and copies of, mail SES sent under its own Message-ID", async () => {
    const ownId = `<${id("sent")}@${domainName}>`;
    const sesMessageId = `0102${crypto.randomBytes(16).toString("hex")}-000000`;
    const deliveredId = `<${sesMessageId}@email.amazonses.com>`;
    const thread = await prisma.thread.create({ data: {} });
    const message = await prisma.message.create({
      data: {
        threadId: thread.id,
        sendingAccountId: first,
        direction: "OUTBOUND",
        status: "STAGING",
        provider: "ses",
        fromAddress: one,
        subject: "Sent through SES",
        textBody: "Hello",
        rfcMessageId: ownId,
      },
    });
    await prisma.messageRecipient.create({
      data: { messageId: message.id, type: "TO", address: "ada@example.net", normalizedAddress: "ada@example.net", ordinal: 0 },
    });
    await prisma.message.update({ where: { id: message.id }, data: { status: "READY", readyAt: new Date() } });
    const attempt = await prisma.deliveryAttempt.create({
      data: {
        messageId: message.id,
        attemptNumber: 1,
        status: "SENDING",
        provider: "ses",
        connectionId,
        providerIdempotencyKey: id("idem"),
        requestHash: "a".repeat(64),
      },
    });
    const ses = new SesSending({ send: async () => ({ MessageId: sesMessageId }) } as never, "us-east-1");
    await deliverAttempt(ctx, { deliveryAttemptId: attempt.id, sending: ses });
    const sent = await prisma.message.findUniqueOrThrow({ where: { id: message.id } });
    expect(sent).toMatchObject({ rfcMessageId: ownId, deliveredRfcMessageId: deliveredId, providerMessageId: sesMessageId });

    // A reply quotes the id SES gave the email; a copy that came back carries it.
    const replyKey = harness.deliver(
      buildRawEmail(email(id("reply"), { inReplyTo: deliveredId })),
      [one],
    );
    const copyKey = harness.deliver(buildRawEmail(email(id("copy"), { messageId: deliveredId })), [two]);
    await readQueue();
    const [reply] = await visible(replyKey);
    const [copy] = await visible(copyKey);
    expect(reply.threadId).toBe(thread.id);
    expect(copy.threadId).toBe(thread.id);

    // Recorded once, never replaced.
    await expect(
      prisma.message.update({ where: { id: message.id }, data: { deliveredRfcMessageId: "<other@email.amazonses.com>" } }),
    ).rejects.toThrow(/delivered Message-ID is immutable/);
  });

  it("handles out-of-order delivery events from the queue: early, late and older events", async () => {
    const sesMessageId = `0102${crypto.randomBytes(16).toString("hex")}-000000`;
    const thread = await prisma.thread.create({ data: {} });
    const message = await prisma.message.create({
      data: {
        threadId: thread.id,
        sendingAccountId: first,
        direction: "OUTBOUND",
        status: "READY",
        readyAt: new Date(),
        provider: "ses",
        fromAddress: one,
        subject: "SES send",
      },
    });
    const attempt = await prisma.deliveryAttempt.create({
      data: {
        messageId: message.id,
        attemptNumber: 1,
        status: "SENDING",
        provider: "ses",
        connectionId,
        providerIdempotencyKey: id("idem"),
        requestHash: "a".repeat(64),
      },
    });
    const now = Date.now();
    harness.event("Delivery", sesMessageId, new Date(now));
    await readQueue();
    expect(await prisma.providerMailEvent.count({ where: { providerMessageId: sesMessageId } })).toBe(1);
    await prisma.$transaction(async (transaction) => {
      await transaction.deliveryAttempt.update({
        where: { id: attempt.id },
        data: { status: "ACCEPTED", providerMessageId: sesMessageId, acceptedAt: new Date(now - 5_000) },
      });
      await reconcileStoredDeliveryEvents(transaction, ctx, {
        provider: "ses",
        deliveryAttemptId: attempt.id,
        providerMessageId: sesMessageId,
      });
    });
    expect((await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).status).toBe("DELIVERED");

    const late = harness.event("Send", sesMessageId, new Date(now - 4_000));
    // The same notice twice (at least once) is recorded once.
    harness.enqueue(late);
    await readQueue();
    expect((await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).status).toBe("DELIVERED");
    harness.event("Bounce", sesMessageId, new Date(now + 5_000));
    await readQueue();
    expect((await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).status).toBe("BOUNCED");
    expect(await prisma.providerMailEvent.count({ where: { providerMessageId: sesMessageId } })).toBe(3);
    expect(harness.waiting()).toBe(0);
  });

  it("keeps mail invisible through a drop-box timeout, then imports it once with no orphans", async () => {
    const name = id("timeout");
    const raw = buildRawEmail(
      email(name, {
        to: [one, two],
        attachments: [{ filename: "a.txt", contentType: "text/plain", bytes: new TextEncoder().encode("a") }],
      }),
    );
    const key = harness.deliver(raw, [one, two]);
    for (const kind of ["timeout", "error"] as const) {
      harness.failNextFetch(kind);
      await readQueue();
      expect(await prisma.mailboxItem.count({ where: { message: { providerMessageId: key } } })).toBe(0);
      // The notice comes back after its lease.
      expect(harness.waiting()).toBe(1);
      harness.passTime(LEASE_MS);
    }
    const putsBefore = state.puts.length;
    await readQueue();
    const messages = await visible(key);
    expect(messages).toHaveLength(1);
    expect(messages[0].mailboxItems).toHaveLength(2);
    expect(messages[0].storageObjects).toHaveLength(2);
    expect(state.puts.length - putsBefore).toBe(2);
    expect(harness.holds(key)).toBe(false);
  });

  it("survives the worker dying between storing and committing", async () => {
    const name = id("crash");
    const bytes = new TextEncoder().encode("attachment that must not be stored twice");
    const raw = buildRawEmail(
      email(name, { to: [one, two], attachments: [{ filename: "keep.txt", contentType: "text/plain", bytes }] }),
    );
    const key = harness.deliver(raw, [one, two], { announce: false });
    const crash = await ingestInboundEmail(ctx, {
      domainId,
      connectionId,
      provider: "ses",
      providerMessageId: key,
      source: "webhook",
      notice: { providerMessageId: key, recipients: [one, two] },
      receiving: harness.receiving,
      boundaryHooks: {
        afterObjectsStored: () => {
          throw new Error("worker killed");
        },
      },
    }).catch((error: unknown) => error);
    expect(crash).toBeInstanceOf(Error);
    const [staged] = await visible(key);
    expect(staged.status).toBe("STAGING");
    expect(staged.mailboxItems).toHaveLength(0);
    const stagedKeys = staged.storageObjects.map((object) => object.objectKey).sort();
    // Acknowledged only after the commit.
    expect(harness.holds(key)).toBe(true);

    harness.announceAgain(key, [one, two]);
    await readQueue();
    const [message] = await visible(key);
    expect(message.status).toBe("READY");
    expect(message.mailboxItems).toHaveLength(2);
    expect(message.storageObjects.map((object) => object.objectKey).sort()).toEqual(stagedKeys);
    expect(message.attachments[0].sha256).toBe(sha256(bytes));
    expect(harness.holds(key)).toBe(false);
  });

  it("takes a message at exactly SES's size limit, with attachments, and refuses one byte more", async () => {
    const name = id("limit");
    const big = crypto.randomBytes(Math.floor(SES_MAX_RAW_BYTES * 0.3));
    const second = crypto.randomBytes(Math.floor(SES_MAX_RAW_BYTES * 0.35));
    const shape = email(name, {
      attachments: [
        { filename: "big.bin", contentType: "application/octet-stream", bytes: big },
        { filename: "second.bin", contentType: "application/octet-stream", bytes: second },
      ],
    });
    const key = harness.deliver(rawEmailOfSize(shape, SES_MAX_RAW_BYTES), [one]);
    await readQueue();
    const [message] = await visible(key);
    expect(message.status).toBe("READY");
    expect(message.storageObjects.find((object) => object.kind === "RAW_SOURCE")!.sizeBytes).toBe(
      BigInt(SES_MAX_RAW_BYTES),
    );
    expect(message.attachments.map((item) => item.sha256).sort()).toEqual([sha256(big), sha256(second)].sort());

    const overName = id("over");
    const overKey = harness.deliver(
      rawEmailOfSize({ ...shape, messageId: `<${overName}@example.net>` }, SES_MAX_RAW_BYTES + 1),
      [one],
    );
    await readQueue();
    expect(await visible(overKey)).toHaveLength(0);
    const receipt = await prisma.inboundReceipt.findFirstOrThrow({ where: { providerEmailId: overKey } });
    expect(receipt.status).toBe("failed");
    // Its notice waits an hour at a time, never dropped; clear it
    // for the cases after this one.
    expect(harness.waiting()).toBe(1);
    harness.drain();
    expect(logged.join("\n")).toContain("RAW_SOURCE_TOO_LARGE");
  }, 120_000);

  it("keeps an email nobody can take yet, and imports it once the address is back", async () => {
    const name = id("unmatched");
    const raw = buildRawEmail(email(name, { to: [two] }));
    await prisma.account.updateMany({ where: { emailAddress: two }, data: { isActive: false } });
    const key = harness.deliver(raw, [two]);
    await readQueue();
    expect(await visible(key)).toHaveLength(0);
    // Its notice waits, and the drop box keeps the only original.
    expect(harness.waiting()).toBe(1);
    expect(harness.holds(key)).toBe(true);
    harness.passTime(LEASE_MS);
    await readQueue();
    expect(harness.waiting()).toBe(1);

    await prisma.account.updateMany({ where: { emailAddress: two }, data: { isActive: true } });
    harness.passTime(60 * 60 * 1000);
    await readQueue();
    const messages = await visible(key);
    expect(messages).toHaveLength(1);
    expect(messages[0].storageObjects.find((object) => object.kind === "RAW_SOURCE")!.sha256).toBe(sha256(raw));
    expect(harness.holds(key)).toBe(false);
    expect(harness.waiting()).toBe(0);
  });

  it("is still imported once when the drop box can't delete it; the leftover expires there", async () => {
    const name = id("delete-fails");
    const key = harness.deliver(buildRawEmail(email(name)), [one]);
    harness.failDeletes(true);
    await readQueue();
    harness.failDeletes(false);
    expect(await visible(key)).toHaveLength(1);
    // Handled: the notice is gone; the copy left in S3 expires in 14 days.
    expect(harness.waiting()).toBe(0);
    expect(harness.holds(key)).toBe(true);
    harness.announceAgain(key, [one]);
    await readQueue();
    expect(await visible(key)).toHaveLength(1);
    expect(harness.holds(key)).toBe(false);
  });

  it("keeps the notice while the drop box refuses access, and imports once it's fixed", async () => {
    const name = id("denied");
    const raw = buildRawEmail(email(name, { to: [one] }));
    // Two is Bcc'd: only the notice names it.
    const key = harness.deliver(raw, [one, two]);
    harness.denyFetch(true);
    await readQueue();
    expect(await visible(key)).toHaveLength(0);
    // Not dropped, not acknowledged: the notice and the original wait.
    expect(harness.waiting()).toBe(1);
    expect(harness.holds(key)).toBe(true);
    harness.passTime(60 * 60 * 1000);
    await readQueue();
    expect(harness.waiting()).toBe(1);

    harness.denyFetch(false);
    harness.passTime(60 * 60 * 1000);
    await readQueue();
    const messages = await visible(key);
    expect(messages).toHaveLength(1);
    expect(messages[0].mailboxItems).toHaveLength(2);
    expect(harness.holds(key)).toBe(false);
    expect(harness.waiting()).toBe(0);
  });

  it("puts no AWS key in any response, log or audit row", async () => {
    const views = JSON.stringify(await listProviderConnections(ctx));
    const audit = JSON.stringify(await prisma.auditEvent.findMany());
    const everything = [views, audit, ...logged].join("\n");
    expect(everything).not.toContain(harness.credential.secretAccessKey);
    expect(everything).not.toContain(harness.credential.accessKeyId);
  });
});
