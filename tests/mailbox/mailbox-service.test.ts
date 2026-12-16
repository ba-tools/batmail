import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  findFirst: vi.fn(),
  count: vi.fn(),
  groupBy: vi.fn(),
  draftCount: vi.fn(),
  trustedCount: vi.fn(),
  readMailObject: vi.fn(),
  sanitize: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    $queryRaw: mocks.queryRaw,
    mailboxItem: {
      findMany: mocks.findMany,
      findFirst: mocks.findFirst,
      count: mocks.count,
      groupBy: mocks.groupBy,
    },
    draft: { count: mocks.draftCount },
    trustedSender: { count: mocks.trustedCount },
  },
}));
vi.mock("@/platform/storage/mail-objects", () => ({ readMailObject: mocks.readMailObject }));
vi.mock("@/modules/mail-content/domain/sanitize-email-html", () => ({
  sanitizeEmailHtml: mocks.sanitize,
}));

import {
  getMailboxMessage,
  getMailboxSummary,
  listMailbox,
} from "@/modules/mailbox/infrastructure/mailbox-service";
import { testContext } from "../support/context";

const ctx = testContext();

function storedItem(overrides: { direction?: string; fromAddress?: string; folder?: string } = {}) {
  return {
    id: "item-1",
    accountId: "account-1",
    messageId: "message-1",
    isRead: true,
    labels: [],
    folder: overrides.folder ?? "INBOX",
    createdAt: new Date("2026-11-14T00:00:00Z"),
    account: { emailAddress: "hello@bat.example", displayName: null },
    message: {
      id: "message-1",
      direction: overrides.direction ?? "INBOUND",
      fromAddress: overrides.fromAddress ?? "Ada <ada@example.com>",
      subject: "Hello",
      textBody: "A long body ".repeat(100),
      threadId: "thread-1",
      providerTimestamp: null,
      createdAt: new Date("2026-11-14T00:00:00Z"),
      rfcMessageId: null,
      inReplyTo: null,
      references: [],
      headers: null,
      recipients: [],
      attachments: [],
      deliveryAttempts: [],
      storageObjects: [
        { kind: "HTML_BODY", state: "AVAILABLE", objectKey: "html-1" },
      ],
    },
  };
}

describe("mailbox service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findMany.mockResolvedValue([]);
    mocks.count.mockResolvedValue(0);
    // The page of ids, then the count (the list is read through SQL).
    mocks.queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join("?").includes("count(*)") ? [{ total: BigInt(0) }] : [],
    );
  });

  /** The SQL text and bound values of the page query. */
  function pageQuery() {
    const call = mocks.queryRaw.mock.calls.find(
      ([strings]) => (strings as TemplateStringsArray).join("?").includes("ORDER BY"),
    )!;
    const [strings, ...values] = call as [TemplateStringsArray, ...unknown[]];
    const sqlValues = values.flatMap((value) =>
      value && typeof value === "object" && "sql" in value
        ? [(value as { sql: string }).sql, ...(((value as unknown) as { values?: unknown[] }).values ?? [])]
        : [value],
    );
    return { text: strings.join("?") + sqlValues.filter((v) => typeof v === "string").join(" "), values: sqlValues };
  }

  it("scopes the list to one domain and searches the full text", async () => {
    mocks.queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("tsvector_to_array")) return [{ lexemes: ["grace"] }];
      return text.includes("count(*)") ? [{ total: BigInt(0) }] : [];
    });
    await listMailbox(ctx, {
      domainId: "11111111-1111-4111-8111-111111111111",
      folder: "INBOX",
      search: "grace",
      limit: 10,
    });
    const query = pageQuery();
    expect(query.text).toContain("a.domain_id =");
    expect(query.text).toContain("m.search_document @@");
    expect(query.values).toContain("11111111-1111-4111-8111-111111111111");
    expect(query.values).toContain("'grace':*");
  });

  it("lists previews, never full bodies", async () => {
    mocks.queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join("?").includes("count(*)")
        ? [{ total: BigInt(1) }]
        : [{ id: "item-1", created_at: new Date("2026-11-14T00:00:00Z") }],
    );
    mocks.findMany.mockResolvedValue([storedItem()]);
    const page = await listMailbox(ctx, { folder: "INBOX", limit: 10 });
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).not.toHaveProperty("textBody");
    expect(page.data[0].preview!.length).toBeLessThanOrEqual(160);
  });

  it("counts unread Inbox conversations per address", async () => {
    mocks.groupBy.mockResolvedValueOnce([{ folder: "INBOX", _count: { _all: 3 } }]);
    mocks.queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join("?").includes("GROUP BY")
        ? [
            { account_id: "account-1", conversations: BigInt(2) },
            { account_id: "account-2", conversations: BigInt(1) },
          ]
        : [{ conversations: BigInt(4) }],
    );
    mocks.findMany.mockResolvedValue([]);
    mocks.draftCount.mockResolvedValue(0);
    const summary = await getMailboxSummary(ctx);
    expect(summary.unreadByAccount).toEqual({ "account-1": 2, "account-2": 1 });
    expect(summary.unread).toBe(3);
    expect(summary.starred).toBe(4);
  });

  it("loads remote content for a trusted sender only", async () => {
    mocks.findFirst.mockResolvedValue(storedItem());
    mocks.readMailObject.mockResolvedValue(
      new TextEncoder().encode('<img src="https://tracker.example/p.gif">'),
    );
    mocks.sanitize.mockReturnValue("<p>safe</p>");

    mocks.trustedCount.mockResolvedValueOnce(1);
    const trusted = await getMailboxMessage(ctx, { messageId: "message-1" });
    expect(mocks.trustedCount).toHaveBeenCalledWith({
      where: { address: "ada@example.com" },
    });
    expect(mocks.sanitize).toHaveBeenLastCalledWith(expect.any(String), {
      allowRemoteContent: true,
    });
    expect(trusted.remoteContentBlocked).toBe(false);
    expect(trusted.senderTrusted).toBe(true);

    mocks.trustedCount.mockResolvedValueOnce(0);
    const untrusted = await getMailboxMessage(ctx, { messageId: "message-1" });
    expect(mocks.sanitize).toHaveBeenLastCalledWith(expect.any(String), {
      allowRemoteContent: false,
    });
    expect(untrusted.remoteContentBlocked).toBe(true);
    expect(untrusted.canTrustSender).toBe(true);
  });

  it("never trusts the sender of sent mail", async () => {
    mocks.findFirst.mockResolvedValue(storedItem({ direction: "OUTBOUND" }));
    mocks.readMailObject.mockResolvedValue(new TextEncoder().encode("<p>x</p>"));
    mocks.sanitize.mockReturnValue("<p>x</p>");
    const sent = await getMailboxMessage(ctx, { messageId: "message-1" });
    expect(mocks.trustedCount).not.toHaveBeenCalled();
    expect(sent.canTrustSender).toBe(false);
  });

  it("loads remote content at once when the install's default says so, except in Spam and sent mail", async () => {
    mocks.readMailObject.mockResolvedValue(
      new TextEncoder().encode('<img src="https://tracker.example/p.gif">'),
    );
    mocks.sanitize.mockReturnValue("<p>safe</p>");
    mocks.trustedCount.mockResolvedValue(0);

    mocks.findFirst.mockResolvedValueOnce(storedItem());
    const loaded = await getMailboxMessage(ctx, { messageId: "message-1", remoteContentDefault: "load" });
    expect(mocks.sanitize).toHaveBeenLastCalledWith(expect.any(String), { allowRemoteContent: true });
    expect(loaded.remoteContentBlocked).toBe(false);

    mocks.findFirst.mockResolvedValueOnce(storedItem());
    const blocked = await getMailboxMessage(ctx, { messageId: "message-1", remoteContentDefault: "block" });
    expect(mocks.sanitize).toHaveBeenLastCalledWith(expect.any(String), { allowRemoteContent: false });
    expect(blocked.remoteContentBlocked).toBe(true);

    mocks.findFirst.mockResolvedValueOnce(storedItem({ folder: "SPAM" }));
    const spam = await getMailboxMessage(ctx, { messageId: "message-1", remoteContentDefault: "load" });
    expect(mocks.sanitize).toHaveBeenLastCalledWith(expect.any(String), { allowRemoteContent: false });
    expect(spam.remoteContentBlocked).toBe(true);

    mocks.findFirst.mockResolvedValueOnce(storedItem({ direction: "OUTBOUND" }));
    await getMailboxMessage(ctx, { messageId: "message-1", remoteContentDefault: "load" });
    expect(mocks.sanitize).toHaveBeenLastCalledWith(expect.any(String), { allowRemoteContent: false });

    // A trusted sender's mail in Spam stays blocked too.
    mocks.trustedCount.mockResolvedValueOnce(1);
    mocks.findFirst.mockResolvedValueOnce(storedItem({ folder: "SPAM" }));
    await getMailboxMessage(ctx, { messageId: "message-1" });
    expect(mocks.sanitize).toHaveBeenLastCalledWith(expect.any(String), { allowRemoteContent: false });
  });
});
