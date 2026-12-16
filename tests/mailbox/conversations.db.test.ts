/**
 * A list of conversations: one entry per conversation in the folder on
 * screen, its newest message there, with who is in it, how many messages it
 * has and exactly which ones a change covers. Runs on the throwaway loopback
 * Postgres of the guarded migration validation.
 */
import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

import type { MailboxFolder } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import {
  bulkMailboxAction,
  bulkMailboxActionForList,
  getMailboxMessage,
  getMailboxSummary,
  listMailbox,
} from "@/modules/mailbox/infrastructure/mailbox-service";
import { testContext } from "../support/context";

const ctx = testContext();
let hello: string;
let sales: string;
let minute = 0;

async function thread() {
  return (await prisma.thread.create({ data: {} })).id;
}

type Seed = {
  folder?: MailboxFolder;
  from?: string;
  isRead?: boolean;
  isStarred?: boolean;
  labels?: string[];
  accountId?: string;
  subject?: string;
};

/** One more message in a conversation, a minute after the one before. */
async function message(threadId: string, seed: Seed = {}) {
  minute += 1;
  const at = new Date(Date.UTC(2026, 10, 1, 9, minute));
  const folder = seed.folder ?? "INBOX";
  const outbound = folder === "SENT";
  const created = await prisma.message.create({
    data: {
      threadId,
      direction: outbound ? "OUTBOUND" : "INBOUND",
      ...(outbound ? { sendingAccountId: seed.accountId ?? hello } : {}),
      status: "READY",
      readyAt: at,
      providerTimestamp: at,
      fromAddress: seed.from ?? (outbound ? "hello@talk.example.com" : "Ada Lovelace <ada@example.net>"),
      subject: seed.subject ?? "Notes",
      textBody: `Message ${minute}`,
    },
  });
  await prisma.mailboxItem.create({
    data: {
      messageId: created.id,
      accountId: seed.accountId ?? hello,
      folder,
      isRead: seed.isRead ?? true,
      isStarred: seed.isStarred ?? false,
      labels: seed.labels ?? [],
      createdAt: at,
      ...(folder === "TRASH"
        ? { previousFolder: "INBOX", trashedAt: at, purgeEligibleAt: new Date(at.getTime() + 30 * 86_400_000) }
        : {}),
    },
  });
  return created.id;
}

const list = (input: Partial<Parameters<typeof listMailbox>[1]> = {}) =>
  listMailbox(ctx, { accountId: hello, folder: "INBOX", limit: 50, conversations: true, ...input });

type Entry = Awaited<ReturnType<typeof list>>["data"][number] & {
  conversation: {
    count: number;
    latestId: string;
    people: Array<{ address: string; you: boolean }>;
    messages: Array<{ id: string; folder: string; isRead: boolean }>;
  };
};
const entries = async (input?: Parameters<typeof list>[0]) => (await list(input)).data as Entry[];

const folderOf = async (messageId: string) =>
  (await prisma.mailboxItem.findFirstOrThrow({ where: { messageId } })).folder;

beforeEach(async () => {
  const run = crypto.randomBytes(4).toString("hex");
  const domain = await prisma.domain.create({ data: { name: `talk-${run}.example.com` } });
  hello = (await prisma.account.create({ data: { domainId: domain.id, emailAddress: `hello@${domain.name}` } })).id;
  sales = (await prisma.account.create({ data: { domainId: domain.id, emailAddress: `sales@${domain.name}` } })).id;
});

describe("a list of conversations", () => {
  it("shows replies as one entry, with the people in it and the sent mail counted", async () => {
    const notes = await thread();
    const sent = await message(notes, { folder: "SENT" });
    const first = await message(notes);
    const other = await thread();
    const alone = await message(other, { subject: "Something else", from: "grace@example.net" });
    const latest = await message(notes, { isRead: false });

    const page = await list();
    expect(page.pagination.total).toBe(2);
    const [talk, single] = page.data as Entry[];
    expect(talk.id).toBe(latest);
    expect(talk.isRead).toBe(false);
    expect(talk.conversation.count).toBe(3);
    expect(talk.conversation.latestId).toBe(latest);
    expect(talk.conversation.people.map((person) => person.you)).toEqual([true, false]);
    // A change here covers what the Inbox holds, not the sent copy.
    expect(talk.conversation.messages.map((entry) => entry.id)).toEqual([first, latest]);
    expect(single.id).toBe(alone);
    expect(single.conversation.count).toBe(1);

    const [sentEntry] = await entries({ folder: "SENT" });
    expect(sentEntry.id).toBe(sent);
    expect(sentEntry.conversation.count).toBe(3);
    expect(sentEntry.conversation.latestId).toBe(latest);
    expect(sentEntry.conversation.messages.map((entry) => entry.id)).toEqual([sent]);
  });

  it("stays unread while any message in it is unread", async () => {
    const talk = await thread();
    await message(talk, { isRead: false });
    await message(talk, { isRead: true });
    expect((await entries())[0].isRead).toBe(false);
  });

  it("keeps separate emails separate, whatever their subject", async () => {
    await message(await thread(), { subject: "Hello" });
    await message(await thread(), { subject: "Re: Hello" });
    expect(await entries()).toHaveLength(2);
  });

  it("keeps one conversation apart in two mailboxes", async () => {
    const talk = await thread();
    await message(talk);
    await message(talk, { accountId: sales });
    const data = (await entries({ accountId: null, domainId: (await prisma.account.findUniqueOrThrow({ where: { id: hello } })).domainId }));
    expect(data.map((entry) => entry.accountId).sort()).toEqual([hello, sales].sort());
    expect(data.every((entry) => entry.conversation.count === 1)).toBe(true);
  });

  it("pages through conversations without repeats or gaps", async () => {
    const threads = [];
    for (let index = 0; index < 7; index += 1) threads.push(await thread());
    // Interleaved, so each conversation's messages are spread over the pages.
    for (let round = 0; round < 3; round += 1) {
      for (const id of threads) await message(id);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof list>> = await list({ limit: 2, cursor });
      expect(page.pagination.total).toBe(7);
      seen.push(...page.data.map((entry) => entry.threadId));
      cursor = page.pagination.nextCursor;
    } while (cursor);
    expect(seen).toEqual([...threads].reverse());
  });

  it("comes back to the Inbox when a reply follows archiving", async () => {
    const talk = await thread();
    const first = await message(talk);
    await bulkMailboxAction(ctx, { targets: [{ messageId: first, accountId: hello }], action: "archive" });
    expect(await entries()).toHaveLength(0);
    const reply = await message(talk, { isRead: false });
    const [entry] = await entries();
    expect(entry.id).toBe(reply);
    expect(entry.conversation.count).toBe(2);
    expect(entry.conversation.messages.map((held) => held.id)).toEqual([reply]);
  });

  it("leaves deleted messages and spam out of the rest, and shows them in their own folder", async () => {
    const talk = await thread();
    const kept = await message(talk);
    const trashed = await message(talk, { folder: "TRASH" });
    const spam = await message(talk, { folder: "SPAM" });
    expect((await entries())[0].conversation).toMatchObject({ count: 1, latestId: kept });
    expect((await entries({ folder: "TRASH" }))[0].conversation).toMatchObject({ count: 1, latestId: trashed });
    expect((await entries({ folder: "SPAM" }))[0].conversation).toMatchObject({ count: 1, latestId: spam });

    const opened = await getMailboxMessage(ctx, { messageId: kept, accountId: hello });
    expect(opened.thread.map((entry) => entry.id)).toEqual([kept]);
  });

  it("filters to unread conversations and still covers all of each", async () => {
    const talk = await thread();
    const unread = await message(talk, { isRead: false });
    const read = await message(talk);
    await message(await thread());
    const data = await entries({ folder: null, search: "in:inbox is:unread" });
    expect(data).toHaveLength(1);
    expect(data[0].conversation.messages.map((entry) => entry.id)).toEqual([unread, read]);
  });

  it("keeps search results as separate messages", async () => {
    const talk = await thread();
    await message(talk, { subject: "Budget" });
    await message(talk, { subject: "Re: Budget" });
    const found = await listMailbox(ctx, { accountId: hello, search: "budget", limit: 50 });
    expect(found.data).toHaveLength(2);
    expect(found.data[0]).not.toHaveProperty("conversation");
  });

  it("counts unread and starred conversations, not messages", async () => {
    const before = await getMailboxSummary(ctx);
    const talk = await thread();
    await message(talk, { isRead: false, isStarred: true });
    await message(talk, { isRead: false, isStarred: true });
    const summary = await getMailboxSummary(ctx);
    expect(summary.unreadByAccount[hello]).toBe(1);
    expect(summary.unread - before.unread).toBe(1);
    expect(summary.starred - before.starred).toBe(1);
  });
});

describe("opening a conversation", () => {
  it("shows all of it, says what was new, and reads all of it", async () => {
    const talk = await thread();
    const sent = await message(talk, { folder: "SENT" });
    const first = await message(talk, { isRead: false });
    const latest = await message(talk, { isRead: false });
    const opened = await getMailboxMessage(ctx, {
      messageId: latest,
      accountId: hello,
      markRead: true,
      wholeConversation: true,
    });
    expect(opened.thread.map((entry) => [entry.id, entry.isRead])).toEqual([
      [sent, true],
      [first, false],
      [latest, false],
    ]);
    expect(await prisma.mailboxItem.count({ where: { accountId: hello, isRead: false } })).toBe(0);
  });

  it("reads only the one message when opened by itself, as from a search", async () => {
    const talk = await thread();
    const first = await message(talk, { isRead: false });
    await message(talk, { isRead: false });
    await getMailboxMessage(ctx, { messageId: first, accountId: hello, markRead: true });
    expect(await prisma.mailboxItem.count({ where: { accountId: hello, isRead: false } })).toBe(1);
  });
});

describe("changing every conversation in the list", () => {
  it("archives whole conversations from the Unread filter", async () => {
    const talk = await thread();
    const unread = await message(talk, { isRead: false });
    const read = await message(talk);
    const sent = await message(talk, { folder: "SENT" });
    const other = await message(await thread());
    await bulkMailboxActionForList(ctx, {
      list: { accountId: hello, search: "in:inbox is:unread", conversations: true },
      action: "archive",
    });
    expect(await folderOf(unread)).toBe("ARCHIVE");
    expect(await folderOf(read)).toBe("ARCHIVE");
    expect(await folderOf(sent)).toBe("SENT");
    expect(await folderOf(other)).toBe("INBOX");
  });
});
