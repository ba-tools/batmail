/**
 * Trash retention. Off by default; once the owner sets a policy the worker
 * purges Trash older than it, one copy at a time: shared content stays for
 * the copies that still hold it and goes with the last one, then the purge
 * job deletes the files and scrubs the content. The purge runs through the
 * worker's own database login. Runs on the throwaway loopback Postgres of
 * the guarded migration validation; storage is in memory.
 */
import crypto from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const objects = vi.hoisted(() => new Map<string, Uint8Array>());

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `retention-${bucket}`,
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

import { prisma } from "@/platform/db/prisma";
import { handleWorkerJob } from "@/worker/handlers";
import {
  getTrashRetention,
  purgeExpiredTrash,
  scheduleTrashRetentionPurge,
  setTrashRetention,
  TrashRetentionError,
} from "@/modules/mail-storage";
import { restoreMailboxItem } from "@/modules/mailbox/infrastructure/mailbox-service";
import { testContext, testWorkerContext } from "../support/context";

const DAY = 24 * 60 * 60 * 1000;
const ctx = testContext();
const globalForPrisma = globalThis as unknown as { prisma: PrismaClient | undefined };
let worker: PrismaClient;

/** Runs `work` through the worker's own login, as the worker process would. */
async function asWorker<T>(work: () => Promise<T>): Promise<T> {
  const owner = globalForPrisma.prisma;
  globalForPrisma.prisma = worker;
  try {
    return await work();
  } finally {
    globalForPrisma.prisma = owner;
  }
}

async function runJobs(type: string) {
  const jobs = await prisma.job.findMany({ where: { type, status: "PENDING" }, orderBy: { createdAt: "asc" } });
  for (const job of jobs) {
    await asWorker(() =>
      handleWorkerJob(testWorkerContext(), {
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
      }),
    );
    await prisma.job.update({ where: { id: job.id }, data: { status: "SUCCEEDED", completedAt: new Date() } });
  }
  return jobs.length;
}

type Fixture = { domainId: string; hello: string; sales: string; domainName: string };

async function fixture(label: string, lifecycle: "ACTIVE" | "ARCHIVED" = "ACTIVE"): Promise<Fixture> {
  const domainName = `${label}-${crypto.randomBytes(3).toString("hex")}.example.com`;
  const domain = await prisma.domain.create({ data: { name: domainName } });
  const account = (local: string) =>
    prisma.account.create({ data: { domainId: domain.id, emailAddress: `${local}@${domainName}` } }).then((row) => row.id);
  const result = { domainId: domain.id, domainName, hello: await account("hello"), sales: await account("sales") };
  if (lifecycle === "ARCHIVED") {
    await prisma.$executeRaw`UPDATE public.domains SET lifecycle = 'ARCHIVED', archived_at = now() WHERE id = ${domain.id}::uuid`;
    await prisma.$executeRaw`UPDATE public.accounts SET archived_at = now() WHERE domain_id = ${domain.id}::uuid`;
  }
  return result;
}

/** A received message with a stored original, held by the addresses given. */
async function message(
  f: Fixture,
  copies: Array<{ accountId: string; trashedDaysAgo: number | null }>,
  options: { direction?: "INBOUND" | "OUTBOUND" } = {},
) {
  const thread = await prisma.thread.create({ data: {} });
  const direction = options.direction ?? "INBOUND";
  const created = await prisma.message.create({
    data: {
      threadId: thread.id,
      direction,
      status: "STAGING",
      fromAddress: direction === "INBOUND" ? "anna@example.net" : `hello@${f.domainName}`,
      sendingAccountId: direction === "OUTBOUND" ? f.hello : null,
      subject: "Old news",
      textBody: "Words that should go with the last copy.",
    },
  });
  await prisma.messageRecipient.create({
    data: { messageId: created.id, type: "TO", address: `hello@${f.domainName}`, normalizedAddress: `hello@${f.domainName}`, ordinal: 0 },
  });
  await prisma.message.update({ where: { id: created.id }, data: { status: "READY", readyAt: new Date() } });
  const key = `raw/${crypto.randomUUID()}`;
  objects.set(`bodies/${key}`, new TextEncoder().encode("raw"));
  await prisma.storageObject.create({
    data: {
      messageId: created.id,
      kind: "RAW_SOURCE",
      bucket: "retention-bodies",
      objectKey: key,
      state: "AVAILABLE",
      sha256: "a".repeat(64),
      sizeBytes: 3,
    },
  });
  const now = Date.now();
  for (const copy of copies) {
    const trashedAt = copy.trashedDaysAgo === null ? null : new Date(now - copy.trashedDaysAgo * DAY);
    await prisma.mailboxItem.create({
      data: {
        messageId: created.id,
        accountId: copy.accountId,
        folder: trashedAt ? "TRASH" : direction === "OUTBOUND" ? "SENT" : "INBOX",
        previousFolder: trashedAt ? (direction === "OUTBOUND" ? "SENT" : "INBOX") : null,
        trashedAt,
        purgeEligibleAt: trashedAt ? new Date(trashedAt.getTime() + 30 * DAY) : null,
      },
    });
  }
  return { messageId: created.id, objectKey: key };
}

async function copiesOf(messageId: string) {
  return prisma.mailboxItem.findMany({
    where: { messageId },
    select: { accountId: true, folder: true, purgedAt: true },
    orderBy: { accountId: "asc" },
  });
}

beforeAll(() => {
  worker = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.WORKER_DATABASE_URL! }) });
});

afterAll(async () => {
  await worker.$disconnect();
});

describe("Trash retention", () => {
  let f: Fixture;
  beforeEach(async () => {
    await prisma.mailRetentionPolicy.deleteMany({});
    await prisma.job.deleteMany({});
    // Each case sees only its own Trash.
    await prisma.mailboxItem.updateMany({ where: { folder: "TRASH", purgedAt: null }, data: { purgedAt: new Date() } });
    f = await fixture("retention");
  });

  it("is off by default: nothing is scheduled and nothing is purged", async () => {
    const old = await message(f, [{ accountId: f.hello, trashedDaysAgo: 400 }]);
    await expect(getTrashRetention(ctx)).resolves.toEqual({ trashRetentionDays: null, updatedAt: null });
    expect(await asWorker(() => scheduleTrashRetentionPurge(testWorkerContext()))).toBe(false);
    expect(await asWorker(() => purgeExpiredTrash(testWorkerContext()))).toEqual({ purged: 0, messagesReleased: 0 });
    expect((await copiesOf(old.messageId))[0].purgedAt).toBeNull();
  });

  it("accepts only the periods it offers, and audits a change without content", async () => {
    await expect(setTrashRetention(ctx, { trashRetentionDays: 45 })).rejects.toBeInstanceOf(TrashRetentionError);
    await setTrashRetention(ctx, { trashRetentionDays: 90 });
    await setTrashRetention(ctx, { trashRetentionDays: 30 });
    await expect(getTrashRetention(ctx)).resolves.toMatchObject({ trashRetentionDays: 30 });
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: "settings.trash_retention.set", correlationId: ctx.correlationId },
      orderBy: { createdAt: "desc" },
    });
    expect(audit.safeMetadata).toEqual({ retentionDays: 30, previousRetentionDays: 90 });
    await setTrashRetention(ctx, { trashRetentionDays: null });
    await expect(getTrashRetention(ctx)).resolves.toMatchObject({ trashRetentionDays: null });
  });

  it("purges Trash older than the policy through the worker, keeping newer Trash and other folders", async () => {
    await setTrashRetention(ctx, { trashRetentionDays: 30 });
    const expired = await message(f, [{ accountId: f.hello, trashedDaysAgo: 31 }]);
    const recent = await message(f, [{ accountId: f.hello, trashedDaysAgo: 29 }]);
    const inbox = await message(f, [{ accountId: f.hello, trashedDaysAgo: null }]);

    expect(await asWorker(() => scheduleTrashRetentionPurge(testWorkerContext()))).toBe(true);
    // Once a day: a second look the same day stages nothing new.
    await asWorker(() => scheduleTrashRetentionPurge(testWorkerContext()));
    expect(await prisma.job.count({ where: { type: "mail.purge_expired_trash" } })).toBe(1);
    expect(await runJobs("mail.purge_expired_trash")).toBe(1);

    expect((await copiesOf(expired.messageId))[0].purgedAt).not.toBeNull();
    expect((await copiesOf(recent.messageId))[0].purgedAt).toBeNull();
    expect((await copiesOf(inbox.messageId))[0].purgedAt).toBeNull();
    expect(await prisma.message.findUniqueOrThrow({ where: { id: expired.messageId }, select: { status: true } })).toEqual({
      status: "PURGE_PENDING",
    });
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "mail.trash.retention_purge" } });
    expect(audit).toMatchObject({ actorType: "WORKER", safeMetadata: { retentionDays: 30, affectedCount: 1, messageCount: 1 } });

    // The purge job deletes the file and scrubs the content.
    expect(await runJobs("mail.purge_message_storage")).toBe(1);
    expect(objects.has(`bodies/${expired.objectKey}`)).toBe(false);
    expect(objects.has(`bodies/${recent.objectKey}`)).toBe(true);
    expect(
      await prisma.message.findUniqueOrThrow({
        where: { id: expired.messageId },
        select: { status: true, subject: true, textBody: true, fromAddress: true },
      }),
    ).toEqual({ status: "PURGED", subject: null, textBody: null, fromAddress: "" });
  });

  it("keeps shared content for the address that still holds it, and purges it with the last copy", async () => {
    await setTrashRetention(ctx, { trashRetentionDays: 30 });
    const shared = await message(f, [
      { accountId: f.hello, trashedDaysAgo: 40 },
      { accountId: f.sales, trashedDaysAgo: null },
    ]);
    await asWorker(() => purgeExpiredTrash(testWorkerContext()));
    const [first, second] = await copiesOf(shared.messageId);
    expect([first, second].map((copy) => copy.purgedAt === null).sort()).toEqual([false, true]);
    expect(await prisma.message.findUniqueOrThrow({ where: { id: shared.messageId }, select: { status: true } })).toEqual({
      status: "READY",
    });
    expect(await prisma.job.count({ where: { type: "mail.purge_message_storage" } })).toBe(0);

    // The other address trashes it too, long ago enough.
    await prisma.mailboxItem.updateMany({
      where: { messageId: shared.messageId, accountId: f.sales },
      data: { folder: "TRASH", previousFolder: "INBOX", trashedAt: new Date(Date.now() - 35 * DAY), purgeEligibleAt: new Date() },
    });
    await asWorker(() => purgeExpiredTrash(testWorkerContext()));
    expect(await prisma.message.findUniqueOrThrow({ where: { id: shared.messageId }, select: { status: true } })).toEqual({
      status: "PURGE_PENDING",
    });
    expect(await runJobs("mail.purge_message_storage")).toBe(1);
    expect(objects.has(`bodies/${shared.objectKey}`)).toBe(false);
  });

  it("erases the draft a purged sent message came from", async () => {
    await setTrashRetention(ctx, { trashRetentionDays: 30 });
    const sent = await message(f, [{ accountId: f.hello, trashedDaysAgo: 60 }], { direction: "OUTBOUND" });
    const draft = await prisma.draft.create({
      data: {
        accountId: f.hello,
        status: "SENT",
        subject: "Old news",
        textBody: "The draft's words",
        queuedMessageId: sent.messageId,
        recipients: { create: [{ type: "TO", address: "ada@example.net", normalizedAddress: "ada@example.net" }] },
      },
    });
    await asWorker(() => purgeExpiredTrash(testWorkerContext()));
    expect(
      await prisma.draft.findUniqueOrThrow({ where: { id: draft.id }, select: { subject: true, textBody: true, status: true } }),
    ).toEqual({ subject: null, textBody: null, status: "SENT" });
    expect(await prisma.draftRecipient.count({ where: { draftId: draft.id } })).toBe(0);
  });

  it("leaves an archived mailbox's Trash alone, and a copy restored before the purge", async () => {
    await setTrashRetention(ctx, { trashRetentionDays: 30 });
    const archived = await fixture("retention-archived", "ARCHIVED");
    const history = await message(archived, [{ accountId: archived.hello, trashedDaysAgo: 100 }]);
    const restored = await message(f, [{ accountId: f.hello, trashedDaysAgo: 100 }]);
    await restoreMailboxItem(ctx, { messageId: restored.messageId, accountId: f.hello });
    await asWorker(() => purgeExpiredTrash(testWorkerContext()));
    expect((await copiesOf(history.messageId))[0].purgedAt).toBeNull();
    expect(await copiesOf(restored.messageId)).toEqual([
      expect.objectContaining({ folder: "INBOX", purgedAt: null }),
    ]);
  });

  it("stops a scheduled purge when the owner turns the policy off", async () => {
    await setTrashRetention(ctx, { trashRetentionDays: 30 });
    const expired = await message(f, [{ accountId: f.hello, trashedDaysAgo: 45 }]);
    await asWorker(() => scheduleTrashRetentionPurge(testWorkerContext()));
    await setTrashRetention(ctx, { trashRetentionDays: null });
    await runJobs("mail.purge_expired_trash");
    expect((await copiesOf(expired.messageId))[0].purgedAt).toBeNull();
  });

  it("works through a large Trash in batches", async () => {
    await setTrashRetention(ctx, { trashRetentionDays: 60 });
    const many = [];
    for (let index = 0; index < 7; index += 1) {
      many.push(await message(f, [{ accountId: f.hello, trashedDaysAgo: 61 + index }]));
    }
    const result = await asWorker(() => purgeExpiredTrash(testWorkerContext(), { batchSize: 3 }));
    expect(result).toEqual({ purged: 7, messagesReleased: 7 });
    expect(await prisma.auditEvent.count({ where: { action: "mail.trash.retention_purge" } })).toBeGreaterThanOrEqual(3);
  });
});
