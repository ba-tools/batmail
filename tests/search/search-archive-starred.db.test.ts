/**
 * Full-text search with filters, Archive and Starred, and the sent-copy thread merge
 * (a received copy of a sent email that came in before the provider
 * reported the Message-ID it sent with joins the sent email's thread once
 * that id is recorded). Runs on the throwaway loopback Postgres of the
 * guarded migration validation; the provider and storage are in memory.
 */
import crypto from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ProviderSendRecord, SendingProvider } from "@/platform/email-providers/capabilities";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const state = vi.hoisted(() => ({ deliveredMessageId: null as string | null, sending: null as unknown }));

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `search-${bucket}`,
  async putMailObject() {},
  async readMailObject() {
    throw new Error("NoSuchKey");
  },
  async deleteMailObject() {},
  async headMailObject() {
    return null;
  },
  async listMailObjects() {
    return [];
  },
}));

vi.mock("@/platform/email-providers/registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/email-providers/registry")>();
  return {
    ...original,
    adapterFor(provider: string) {
      if (provider !== "resend") throw new Error("wrong adapter");
      return {
        provider: "resend",
        checkCredential: async () => ["receiving", "sending", "domain_setup"],
        sending: state.sending,
      };
    },
  };
});

import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { handleWorkerJob } from "@/worker/handlers";
import { deliverAttempt } from "@/modules/outbound/infrastructure/deliver-attempt";
import {
  bulkMailboxAction,
  getMailboxSummary,
  listMailbox,
  MailboxError,
} from "@/modules/mailbox/infrastructure/mailbox-service";
import { credentialPurposeFor } from "@/platform/email-providers/registry";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { testContext } from "../support/context";

const ctx = testContext();

type Fixture = {
  connectionId: string;
  domainId: string;
  hello: string;
  billing: string;
  domainName: string;
};

async function fixtureFor(label: string): Promise<Fixture> {
  const run = crypto.randomBytes(4).toString("hex");
  const domainName = `${label}-${run}.example.com`;
  const connectionId = (
    await prisma.$transaction(async (transaction) => {
      const created = await transaction.providerConnection.create({
        data: {
          provider: "resend",
          name: `Resend ${run}`,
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
      return created;
    })
  ).id;
  const domainId = (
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
  await prisma.domainProviderSetup.create({
    data: { domainId, connectionId, provider: "resend", providerDomainId: `rd-${run}`, receivingEnabled: true, sendingEnabled: true },
  });
  const hello = (await prisma.account.create({ data: { domainId, emailAddress: `hello@${domainName}` } })).id;
  const billing = (await prisma.account.create({ data: { domainId, emailAddress: `billing@${domainName}` } })).id;
  return { connectionId, domainId, hello, billing, domainName };
}

/** A received email, staged then made READY the way the pipeline does, in each mailbox named. */
async function receive(
  ctx: RequestContext, fixture: Fixture,
  input: {
    accounts: string[];
    from: string;
    fromName?: string;
    subject: string;
    body: string;
    to?: string[];
    attachment?: string;
    receivedAt?: Date;
    rfcMessageId?: string;
    inReplyTo?: string;
    threadId?: string;
    folder?: "INBOX" | "TRASH";
  },
) {
  const threadId = input.threadId ?? (await prisma.thread.create({ data: {} })).id;
  const message = await prisma.message.create({
    data: {
      threadId,
      direction: "INBOUND",
      status: "STAGING",
      provider: "resend",
      providerMessageId: `re-${crypto.randomUUID()}`,
      providerTimestamp: input.receivedAt ?? new Date(),
      rfcMessageId: input.rfcMessageId ?? `<${crypto.randomUUID()}@example.net>`,
      inReplyTo: input.inReplyTo ?? null,
      fromAddress: input.from,
      fromName: input.fromName ?? null,
      subject: input.subject,
      textBody: input.body,
    },
  });
  const to = input.to ?? [`hello@${fixture.domainName}`];
  await prisma.messageRecipient.createMany({
    data: to.map((address, ordinal) => ({
      messageId: message.id,
      type: "TO" as const,
      address,
      normalizedAddress: address.toLowerCase(),
      ordinal,
    })),
  });
  if (input.attachment) {
    await prisma.messageAttachment.create({
      data: { messageId: message.id, filename: input.attachment },
    });
  }
  await prisma.$transaction(async (transaction) => {
    await transaction.message.update({ where: { id: message.id }, data: { status: "READY", readyAt: new Date() } });
    for (const accountId of input.accounts) {
      await transaction.mailboxItem.create({
        data: {
          messageId: message.id,
          accountId,
          folder: input.folder ?? "INBOX",
          ...(input.folder === "TRASH" ? { previousFolder: "INBOX", trashedAt: new Date() } : {}),
          createdAt: input.receivedAt ?? new Date(),
        },
      });
    }
  });
  return { messageId: message.id, threadId };
}

function ids(page: Awaited<ReturnType<typeof listMailbox>>) {
  return page.data.map((item) => `${item.accountId}:${item.id}`);
}

describe("search, Archive and Starred", () => {
  let fixture: Fixture;
  const mail: Record<string, { messageId: string; threadId: string }> = {};

  beforeAll(async () => {
    fixture = await fixtureFor("mailbox");
    mail.invoice = await receive(ctx, fixture, {
      accounts: [fixture.hello, fixture.billing],
      from: "anna@lindqvist-studio.example",
      fromName: "Anna Lindqvist",
      subject: "November statement",
      body: "Please find the reconciliation for the warehouse lease attached.",
      to: [`hello@${fixture.domainName}`, `billing@${fixture.domainName}`],
      attachment: "statement-november.pdf",
      receivedAt: new Date("2026-11-20T10:00:00Z"),
    });
    mail.lunch = await receive(ctx, fixture, {
      accounts: [fixture.hello],
      from: "omar@example.net",
      fromName: "Omar",
      subject: "Lunch on Friday?",
      body: "There's a new ramen place near the office. 100% worth it.",
      receivedAt: new Date("2026-12-01T19:30:00Z"),
    });
    mail.trashed = await receive(ctx, fixture, {
      accounts: [fixture.hello],
      from: "promo@shop.example",
      subject: "Warehouse sale",
      body: "Everything in the warehouse must go.",
      folder: "TRASH",
      receivedAt: new Date("2026-12-02T08:00:00Z"),
    });
  });

  it("finds a message by a word in its body across all addresses", async () => {
    const page = await listMailbox(ctx, { search: "reconciliation", limit: 50 });
    expect(ids(page).sort()).toEqual(
      [`${fixture.hello}:${mail.invoice.messageId}`, `${fixture.billing}:${mail.invoice.messageId}`].sort(),
    );
    expect(page.pagination.total).toBe(2);
    // Words match as prefixes, in any order, case aside.
    expect(ids(await listMailbox(ctx, { search: "WAREHOUSE reconcil", limit: 50 }))).toHaveLength(2);
    // Subject, sender name, sender domain, recipient and file name too.
    for (const word of ["november", "lindqvist", "lindqvist-studio", "billing", "statement-november.pdf", "statement"]) {
      expect(ids(await listMailbox(ctx, { accountId: fixture.hello, search: word, limit: 50 })), word).toEqual([
        `${fixture.hello}:${mail.invoice.messageId}`,
      ]);
    }
  });

  it("matches a phrase in order, and treats search input as words only", async () => {
    expect(ids(await listMailbox(ctx, { accountId: fixture.hello, search: '"warehouse lease"', limit: 50 }))).toEqual([
      `${fixture.hello}:${mail.invoice.messageId}`,
    ]);
    expect(ids(await listMailbox(ctx, { search: '"lease warehouse"', limit: 50 }))).toEqual([]);
    // Punctuation alone matches nothing; quotes, backslashes and SQL are words.
    expect(ids(await listMailbox(ctx, { search: "!!! ???", limit: 50 }))).toEqual([]);
    for (const hostile of ["'); DROP TABLE messages; --", "\\' OR 1=1", "a:* | b", "it's"]) {
      const page = await listMailbox(ctx, { search: hostile, limit: 50 });
      expect(Array.isArray(page.data)).toBe(true);
    }
    expect(await prisma.message.count()).toBeGreaterThan(0);
    // `%` in a filter is a percent sign, not a wildcard.
    expect(ids(await listMailbox(ctx, { search: "from:%", limit: 50 }))).toEqual([]);
  });

  it("filters by from, to, address, attachment, label, folder and date", async () => {
    const list = async (search: string, extra: Partial<Parameters<typeof listMailbox>[1]> = {}) =>
      ids(await listMailbox(ctx, { search, limit: 50, ...extra })).sort();
    const invoiceHello = `${fixture.hello}:${mail.invoice.messageId}`;
    const invoiceBilling = `${fixture.billing}:${mail.invoice.messageId}`;
    const lunch = `${fixture.hello}:${mail.lunch.messageId}`;
    const trashed = `${fixture.hello}:${mail.trashed.messageId}`;

    expect(await list("from:omar")).toEqual([lunch]);
    expect(await list("from:Lindqvist")).toEqual([invoiceBilling, invoiceHello].sort());
    expect(await list(`to:billing@${fixture.domainName}`)).toEqual([invoiceBilling, invoiceHello].sort());
    expect(await list(`address:billing@${fixture.domainName}`)).toEqual([invoiceBilling]);
    expect(await list("has:attachment")).toEqual([invoiceBilling, invoiceHello].sort());
    // Trash is left out unless asked for.
    expect(await list("warehouse")).toEqual([invoiceBilling, invoiceHello].sort());
    expect(await list("warehouse in:trash")).toEqual([trashed]);
    expect(await list("warehouse in:anywhere")).toEqual([invoiceBilling, invoiceHello, trashed].sort());
    // Days are the reader's: 19:30 UTC on 1 Dec is 2 Dec in Kolkata.
    expect(await list("after:2026-12-01 before:2026-12-02")).toEqual([lunch]);
    expect(await list("after:2026-12-02", { timeZone: "Asia/Kolkata" })).toEqual([lunch]);
    expect(await list("before:2026-11-21")).toEqual([invoiceBilling, invoiceHello].sort());
    await bulkMailboxAction(ctx, {
      targets: [{ messageId: mail.lunch.messageId, accountId: fixture.hello }],
      action: "addLabel",
      label: "Team plans",
    });
    expect(await list('label:"Team plans"')).toEqual([lunch]);
    expect(await list("is:unread from:omar")).toEqual([lunch]);
  });

  it("pages through search results without repeats", async () => {
    const first = await listMailbox(ctx, { search: "in:anywhere", limit: 2 });
    expect(first.data).toHaveLength(2);
    expect(first.pagination.hasMore).toBe(true);
    const second = await listMailbox(ctx, {
      search: "in:anywhere",
      limit: 2,
      cursor: first.pagination.nextCursor,
    });
    expect(new Set([...ids(first), ...ids(second)]).size).toBe(ids(first).length + ids(second).length);
    // A cursor that isn't one starts from the top instead of failing.
    const broken = await listMailbox(ctx, { limit: 2, cursor: "not-a-cursor" });
    expect(broken.data.length).toBeGreaterThan(0);
  });

  it("archives out of the Inbox and back, keeps Trash's way back, and stars per address", async () => {
    const target = { messageId: mail.invoice.messageId, accountId: fixture.hello };
    const act = (action: Parameters<typeof bulkMailboxAction>[1]["action"], targets = [target]) =>
      bulkMailboxAction(ctx, { targets, action });
    const folderOf = async () =>
      (await prisma.mailboxItem.findFirstOrThrow({ where: { messageId: target.messageId, accountId: target.accountId } })).folder;

    expect(await act("archive")).toBe(1);
    expect(await folderOf()).toBe("ARCHIVE");
    // Archive never deletes and leaves the other address's copy alone.
    const billingCopy = await prisma.mailboxItem.findFirstOrThrow({ where: { messageId: target.messageId, accountId: fixture.billing } });
    expect(billingCopy.folder).toBe("INBOX");
    expect((await listMailbox(ctx, { folder: "ARCHIVE", limit: 50 })).data.map((item) => item.id)).toContain(target.messageId);
    expect(ids(await listMailbox(ctx, { accountId: fixture.hello, folder: "INBOX", limit: 50 }))).not.toContain(
      `${fixture.hello}:${target.messageId}`,
    );
    // Archiving twice changes nothing; only Inbox mail archives.
    expect(await act("archive")).toBe(0);
    // Trash from Archive, then restore: back to Archive.
    await act("trash");
    expect(await folderOf()).toBe("TRASH");
    expect(await act("archive")).toBe(0);
    await act("restore");
    expect(await folderOf()).toBe("ARCHIVE");
    expect(await act("moveToInbox")).toBe(1);
    expect(await folderOf()).toBe("INBOX");
    expect(await act("moveToInbox")).toBe(0);

    expect(await act("star")).toBe(1);
    const starred = await listMailbox(ctx, { folder: "STARRED", limit: 50 });
    expect(ids(starred)).toEqual([`${fixture.hello}:${target.messageId}`]);
    expect(starred.data[0].isStarred).toBe(true);
    expect(ids(await listMailbox(ctx, { search: "is:starred", limit: 50 }))).toEqual([`${fixture.hello}:${target.messageId}`]);
    expect((await getMailboxSummary(ctx)).starred).toBe(1);
    // Starred mail in Trash isn't in Starred.
    await act("trash");
    expect(ids(await listMailbox(ctx, { folder: "STARRED", limit: 50 }))).toEqual([]);
    expect((await getMailboxSummary(ctx)).starred).toBe(0);
    await act("restore");
    expect(await act("unstar")).toBe(1);
    expect((await getMailboxSummary(ctx)).starred).toBe(0);

    const audit = await prisma.auditEvent.findMany({
      where: { action: { in: ["mail.bulk.archive", "mail.bulk.moveToInbox", "mail.bulk.star", "mail.bulk.unstar"] } },
    });
    expect(audit.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(audit)).not.toContain("reconciliation");
  });

  it("leaves an archived mailbox alone", async () => {
    const archived = await fixtureFor("archived");
    const kept = await receive(ctx, archived, { accounts: [archived.hello], from: "x@example.net", subject: "Old", body: "kept as history" });
    await prisma.domain.update({ where: { id: archived.domainId }, data: { lifecycle: "ARCHIVED", archivedAt: new Date() } });
    await expect(
      bulkMailboxAction(ctx, {
        targets: [{ messageId: kept.messageId, accountId: archived.hello }],
        action: "star",
      }),
    ).rejects.toEqual(new MailboxError("MAILBOX_READ_ONLY"));
    // Default search covers mailboxes in use; the archived scope finds it.
    expect(ids(await listMailbox(ctx, { search: "history", limit: 50 }))).toEqual([]);
    expect(ids(await listMailbox(ctx, { scope: "archived", search: "history", limit: 50 }))).toHaveLength(1);
  });

  it("keeps purged mail out of search", async () => {
    const gone = await receive(ctx, fixture, { accounts: [fixture.hello], from: "z@example.net", subject: "Zeppelin", body: "zeppelin" });
    expect(ids(await listMailbox(ctx, { search: "zeppelin", limit: 50 }))).toHaveLength(1);
    await prisma.mailboxItem.updateMany({
      where: { messageId: gone.messageId },
      data: { folder: "TRASH", trashedAt: new Date(), purgedAt: new Date() },
    });
    await prisma.message.update({
      where: { id: gone.messageId },
      data: { status: "PURGE_PENDING", purgeRequestedAt: new Date() },
    });
    expect(ids(await listMailbox(ctx, { search: "zeppelin in:anywhere", limit: 50 }))).toEqual([]);
    const [row] = await prisma.$queryRaw<Array<{ indexed: boolean }>>`
      SELECT search_document IS NOT NULL AS indexed FROM public.messages WHERE id = ${gone.messageId}::uuid`;
    expect(row.indexed).toBe(false);
  });
});

function fakeResend(providerMessageId: string): SendingProvider {
  return {
    provider: "resend",
    idempotencyWindowMs: 24 * 60 * 60 * 1000,
    reportsDeliveredMessageIdLater: true,
    async send() {
      return { providerMessageId };
    },
    async lookUp(id: string): Promise<ProviderSendRecord | null> {
      return {
        providerMessageId: id,
        from: "hello@example.com",
        to: ["hello@example.com"],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: "Hello",
        createdAt: new Date(),
        lastEvent: state.deliveredMessageId ? "delivered" : "queued",
        deliveredMessageId: state.deliveredMessageId,
      };
    },
  };
}

describe("a received copy that came in before the delivered Message-ID joins the sent thread", () => {
  let fixture: Fixture;

  beforeAll(async () => {
    fixture = await fixtureFor("sent-copy");
  });

  async function sendToSelf() {
    const thread = await prisma.thread.create({ data: {} });
    const message = await prisma.message.create({
      data: {
        threadId: thread.id,
        sendingAccountId: fixture.hello,
        direction: "OUTBOUND",
        status: "STAGING",
        provider: "resend",
        fromAddress: `hello@${fixture.domainName}`,
        subject: "Note to self",
        textBody: "Hi me",
        rfcMessageId: `<${crypto.randomUUID()}@${fixture.domainName}>`,
      },
    });
    await prisma.messageRecipient.create({
      data: {
        messageId: message.id,
        type: "TO",
        address: `billing@${fixture.domainName}`,
        normalizedAddress: `billing@${fixture.domainName}`,
        ordinal: 0,
      },
    });
    await prisma.message.update({ where: { id: message.id }, data: { status: "READY", readyAt: new Date() } });
    await prisma.mailboxItem.create({
      data: { messageId: message.id, accountId: fixture.hello, folder: "SENT", isRead: true },
    });
    const attempt = await prisma.deliveryAttempt.create({
      data: {
        messageId: message.id,
        attemptNumber: 1,
        status: "SENDING",
        provider: "resend",
        connectionId: fixture.connectionId,
        providerIdempotencyKey: crypto.randomUUID(),
        requestHash: "a".repeat(64),
      },
    });
    state.deliveredMessageId = null;
    state.sending = fakeResend(`re-${crypto.randomUUID()}`);
    await deliverAttempt(ctx, {
      deliveryAttemptId: attempt.id,
      sending: state.sending as SendingProvider,
    });
    return { message, threadId: thread.id, attemptId: attempt.id };
  }

  async function runFollowUp(deliveryAttemptId: string) {
    const job = await prisma.job.findFirstOrThrow({
      where: {
        type: "mail.record_delivered_message_id",
        status: { in: ["PENDING", "RETRY_SCHEDULED"] },
        payload: { path: ["deliveryAttemptId"], equals: deliveryAttemptId },
      },
      orderBy: { createdAt: "desc" },
    });
    return handleWorkerJob(ctx, {
      id: job.id,
      correlationId: job.correlationId,
      queue: job.queue,
      type: job.type,
      payload: job.payload,
      attemptCount: 1,
      maxAttempts: job.maxAttempts,
      idempotencyKey: job.idempotencyKey,
      leaseOwner: "test",
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
  }

  it("merges the copy's thread, with replies and reply drafts, once and only once", async () => {
    const sent = await sendToSelf();
    const delivered = `<0100-${crypto.randomUUID()}@email.amazonses.com>`;
    // The copy comes back to billing@ before Resend reports the id: it starts
    // its own thread, and a reply to the copy joins that thread.
    const copy = await receive(ctx, fixture, {
      accounts: [fixture.billing],
      from: `hello@${fixture.domainName}`,
      subject: "Note to self",
      body: "Hi me",
      to: [`billing@${fixture.domainName}`],
      rfcMessageId: delivered,
    });
    expect(copy.threadId).not.toBe(sent.threadId);
    const reply = await receive(ctx, fixture, {
      accounts: [fixture.hello],
      from: `billing@${fixture.domainName}`,
      subject: "Re: Note to self",
      body: "Got it",
      rfcMessageId: `<${crypto.randomUUID()}@example.net>`,
      inReplyTo: delivered,
      threadId: copy.threadId,
    });
    const draft = await prisma.draft.create({
      data: {
        accountId: fixture.billing,
        threadId: copy.threadId,
        parentMessageId: copy.messageId,
        subject: "Re: Note to self",
      },
    });

    state.deliveredMessageId = delivered;
    await runFollowUp(sent.attemptId);

    const threads = await prisma.message.findMany({
      where: { id: { in: [sent.message.id, copy.messageId, reply.messageId] } },
      select: { threadId: true },
    });
    expect(new Set(threads.map((row) => row.threadId))).toEqual(new Set([sent.threadId]));
    expect((await prisma.draft.findUniqueOrThrow({ where: { id: draft.id } })).threadId).toBe(sent.threadId);
    expect(await prisma.thread.count({ where: { id: copy.threadId } })).toBe(0);
    const audit = await prisma.auditEvent.findMany({
      where: { action: "mail.thread.merge_sent_copy", targetId: sent.message.id },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0].safeMetadata).toMatchObject({ affectedCount: 2 });
  });

  it("leaves threads alone when the copy arrives after the id was recorded", async () => {
    const sent = await sendToSelf();
    const delivered = `<0100-${crypto.randomUUID()}@email.amazonses.com>`;
    state.deliveredMessageId = delivered;
    await runFollowUp(sent.attemptId);
    expect(
      await prisma.auditEvent.count({
        where: { action: "mail.thread.merge_sent_copy", targetId: sent.message.id },
      }),
    ).toBe(0);
  });

  it("never moves an unrelated message, even through the database directly", async () => {
    const sent = await sendToSelf();
    const stranger = await receive(ctx, fixture, {
      accounts: [fixture.hello],
      from: "stranger@example.net",
      subject: "Unrelated",
      body: "nothing to do with it",
    });
    await expect(
      prisma.message.update({ where: { id: stranger.messageId }, data: { threadId: sent.threadId } }),
    ).rejects.toThrow(/threading is immutable/);
    const [{ moved }] = await prisma.$queryRaw<Array<{ moved: number }>>`
      SELECT private.merge_sent_copy_threads(${stranger.messageId}::uuid) AS moved`;
    expect(Number(moved)).toBe(0);
  });
});
