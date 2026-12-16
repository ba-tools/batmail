/**
 * "All results": one change to every message a list shows, loaded or not,
 * on the server, in batches. Only the list's own messages change, only those
 * there when the request began, each batch audited, and an archived mailbox
 * is refused. Runs on the throwaway loopback Postgres of the guarded
 * migration validation.
 */
import { beforeAll, describe, expect, it } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

import { prisma } from "@/platform/db/prisma";
import { bulkMailboxActionForList, listMailbox } from "@/modules/mailbox/infrastructure/mailbox-service";
import { testContext } from "../support/context";

const ctx = testContext();
let hello: string;
let sales: string;
let archivedAddress: string;

/** `count` received messages in a mailbox, a minute apart, newest at `newest`. */
async function seed(accountId: string, count: number, subject: string, newest = new Date("2026-12-01T12:00:00Z")) {
  await prisma.$executeRaw`
    WITH seq AS (
      SELECT g, gen_random_uuid() AS thread_id, gen_random_uuid() AS message_id,
             ${newest}::timestamptz - (g || ' minutes')::interval AS at
      FROM generate_series(1, ${count}::int) AS g
    ),
    threads AS (INSERT INTO public.threads (id) SELECT thread_id FROM seq),
    messages AS (
      INSERT INTO public.messages
        (id, thread_id, direction, status, ready_at, provider_timestamp, from_address, subject, text_body)
      SELECT message_id, thread_id, 'INBOUND', 'READY', at, at, 'sender@example.net', ${subject}, 'Body ' || g
      FROM seq
    )
    INSERT INTO public.mailbox_items (message_id, account_id, folder, is_read, created_at)
    SELECT message_id, ${accountId}::uuid, 'INBOX', false, at FROM seq`;
}

async function folders(accountId: string) {
  const rows = await prisma.mailboxItem.groupBy({ by: ["folder"], where: { accountId }, _count: { _all: true } });
  return Object.fromEntries(rows.map((row) => [row.folder, row._count._all]));
}

beforeAll(async () => {
  const domain = await prisma.domain.create({ data: { name: "bulk.example.com" } });
  hello = (await prisma.account.create({ data: { domainId: domain.id, emailAddress: "hello@bulk.example.com" } })).id;
  sales = (await prisma.account.create({ data: { domainId: domain.id, emailAddress: "sales@bulk.example.com" } })).id;
  const old = await prisma.domain.create({ data: { name: "old.example.com" } });
  archivedAddress = (await prisma.account.create({ data: { domainId: old.id, emailAddress: "hello@old.example.com" } })).id;
  await seed(hello, 1_150, "Weekly report");
  await seed(hello, 20, "Invoice");
  await seed(sales, 30, "Weekly report");
  await seed(archivedAddress, 5, "Old news");
  await prisma.domain.update({ where: { id: old.id }, data: { lifecycle: "ARCHIVED", archivedAt: new Date() } });
}, 120_000);

describe("changing all results", () => {
  it("archives every message the list shows, loaded or not, in audited batches", async () => {
    const before = await listMailbox(ctx, { accountId: hello, folder: "INBOX", search: "weekly", limit: 50 });
    expect(before.pagination.total).toBe(1_150);

    const result = await bulkMailboxActionForList(ctx, {
      list: { accountId: hello, folder: "INBOX", search: "weekly" },
      action: "archive",
    });
    expect(result).toEqual({ matched: 1_150, affected: 1_150, remaining: false });
    // Only the list's messages: the invoices and the other address stay.
    expect(await folders(hello)).toEqual({ ARCHIVE: 1_150, INBOX: 20 });
    expect(await folders(sales)).toEqual({ INBOX: 30 });
    const audits = await prisma.auditEvent.findMany({ where: { action: "mail.bulk.archive" } });
    expect(audits).toHaveLength(3);
    expect(audits.reduce((sum, event) => sum + Number((event.safeMetadata as { affectedCount: number }).affectedCount), 0)).toBe(1_150);
  });

  it("leaves mail that arrives after the request began", async () => {
    await seed(sales, 3, "Late", new Date(Date.now() + 60 * 60 * 1000));
    const result = await bulkMailboxActionForList(ctx, { list: { accountId: sales, folder: "INBOX" }, action: "markRead" });
    expect(result.matched).toBe(30);
    expect(await prisma.mailboxItem.count({ where: { accountId: sales, isRead: false } })).toBe(3);
  });

  it("labels across every folder but Trash and Spam for a search", async () => {
    const result = await bulkMailboxActionForList(ctx, {
      list: { accountId: hello, search: "weekly" },
      action: "addLabel",
      label: "Reports",
    });
    expect(result.affected).toBe(1_150);
    expect(await prisma.mailboxItem.count({ where: { accountId: hello, labels: { has: "Reports" } } })).toBe(1_150);
  });

  it("refuses an archived mailbox and changes nothing in it", async () => {
    await expect(
      bulkMailboxActionForList(ctx, { list: { accountId: archivedAddress, folder: "INBOX" }, action: "trash" }),
    ).rejects.toMatchObject({ code: "MAILBOX_READ_ONLY" });
    expect(await folders(archivedAddress)).toEqual({ INBOX: 5 });
  });
});
