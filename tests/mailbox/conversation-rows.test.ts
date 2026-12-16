import { describe, expect, it } from "vitest";
import {
  changeRow,
  changeTarget,
  coversRow,
  dropFromRow,
  openConversation,
  readRow,
  replyParent,
  rowKey,
  rowOpens,
  rowShows,
  undoRowChange,
} from "@/components/mail/conversation";
import { listQuery } from "@/components/mail/mail-api";
import { readScope } from "@/components/mail/mailbox-scope";
import { mergeFirstPage } from "@/components/mail/use-message-list";
import type { ConversationMessage, MailListItem, MessageDetail } from "@/components/mail/types";

function part(id: string, overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return { id, direction: "inbound", folder: "INBOX", isRead: true, isStarred: false, labels: [], ...overrides };
}

/** A conversation's row: its newest message here is the last one given. */
function talk(threadId: string, messages: ConversationMessage[], createdAt = "2026-11-14T00:00:00.000Z"): MailListItem {
  const head = messages[messages.length - 1];
  return {
    id: head.id,
    accountId: "a1",
    direction: head.direction,
    fromAddress: "x@example.com",
    toAddresses: [],
    ccAddresses: [],
    bccAddresses: [],
    subject: threadId,
    preview: null,
    hasAttachments: false,
    isRead: messages.every((message) => message.isRead),
    isStarred: messages.some((message) => message.isStarred),
    labels: [...new Set(messages.flatMap((message) => message.labels))],
    createdAt,
    folder: head.folder,
    threadId,
    account: null,
    delivery: null,
    conversation: { count: messages.length, latestId: head.id, people: [], messages },
  };
}
const ids = (...values: string[]) => new Set(values);

describe("a change to a conversation's row", () => {
  it("covers every message here it can apply to", () => {
    const row = talk("t1", [part("m1", { folder: "ARCHIVE" }), part("m2", { direction: "outbound" }), part("m3")]);
    expect(changeTarget("archive", row)?.ids).toEqual(["m2", "m3"]);
    expect(changeTarget("spam", row)?.ids).toEqual(["m1", "m3"]);
    expect(changeTarget("delete", row)?.ids).toEqual(["m1", "m2", "m3"]);
    expect(changeTarget("markUnread", row)?.ids).toEqual(["m1", "m2", "m3"]);
    expect(changeTarget("notSpam", row)).toBeNull();
  });

  it("stars the newest message and clears every star", () => {
    const row = talk("t1", [part("m1", { isStarred: true }), part("m2"), part("m3")]);
    expect(changeTarget("star", row)?.ids).toEqual(["m3"]);
    expect(changeTarget("unstar", row)?.ids).toEqual(["m1"]);
  });

  it("is unread until every message in it is read", () => {
    const row = talk("t1", [part("m1", { isRead: false }), part("m2", { isRead: false })]);
    expect(changeRow(row, ids("m1"), "markRead").isRead).toBe(false);
    expect(changeRow(row, ids("m1", "m2"), "markRead").isRead).toBe(true);
    expect(readRow(row).isRead).toBe(true);
  });

  it("keeps the rest when one message leaves", () => {
    const row = talk("t1", [part("m1"), part("m2", { isRead: false })]);
    expect(coversRow(row, ids("m2"))).toBe(false);
    expect(coversRow(row, ids("m1", "m2"))).toBe(true);
    const left = dropFromRow(row, ids("m2"));
    expect(left.conversation?.messages.map((message) => message.id)).toEqual(["m1"]);
    expect(left.isRead).toBe(true);
  });

  it("undoes only what didn't save, and keeps a reply that came in since", () => {
    const original = talk("t1", [part("m1", { isRead: false }), part("m2", { isRead: false })]);
    const current = talk("t1", [part("m1"), part("m2"), part("m3", { isRead: false })]);
    const undone = undoRowChange(current, original, ids("m2"), "markRead");
    expect(undone.conversation?.messages.map((message) => [message.id, message.isRead])).toEqual([
      ["m1", true],
      ["m2", false],
      ["m3", false],
    ]);
  });
});

describe("the open message and its row", () => {
  const row = talk("t1", [part("m1"), part("m2")]);
  row.conversation!.latestId = "sent";

  it("opens the newest message, also one in another folder", () => {
    expect(rowOpens(row)).toEqual({ messageId: "sent", accountId: "a1" });
  });

  it("finds its row by any message of the conversation, in the same mailbox", () => {
    expect(rowShows(row, { messageId: "sent", accountId: "a1" }, null)).toBe(true);
    expect(rowShows(row, { messageId: "m1", accountId: "a1" }, null)).toBe(true);
    expect(rowShows(row, { messageId: "older", accountId: "a1" }, "t1")).toBe(true);
    expect(rowShows(row, { messageId: "older", accountId: "a1" }, null)).toBe(false);
    expect(rowShows(row, { messageId: "m1", accountId: "a2" }, "t1")).toBe(false);
  });

  const entry = (id: string, direction: "inbound" | "outbound", folder: "INBOX" | "SENT") => ({
    id,
    accountId: "a1",
    direction,
    fromAddress: `${id}@example.com`,
    subject: null,
    preview: null,
    isRead: true,
    createdAt: "2026-11-14T00:00:00.000Z",
    isCurrent: id === "m2",
    folder,
  });
  const data = {
    id: "m2",
    accountId: "a1",
    threadId: "t1",
    direction: "outbound",
    folder: "SENT",
    fromAddress: "me@example.com",
    thread: [entry("m1", "inbound", "INBOX"), entry("m2", "outbound", "SENT")],
  } as unknown as MessageDetail;

  it("acts on the folder on screen when the list doesn't hold the conversation", () => {
    expect(changeTarget("archive", openConversation(data, "INBOX"))?.ids).toEqual(["m1"]);
    expect(changeTarget("delete", openConversation(data, "SENT"))?.ids).toEqual(["m2"]);
    expect(rowKey(openConversation(data, "INBOX"))).toBe("a1:thread:t1");
  });

  it("replies to the last received message when the newest is one's own", () => {
    expect(replyParent(data)?.id).toBe("m1");
    expect(replyParent({ ...data, thread: [data.thread[1]] })).toBeNull();
  });
});

describe("live updates in a list of conversations", () => {
  const at = (day: number) => `2026-11-${String(day).padStart(2, "0")}T00:00:00.000Z`;
  const row = (threadId: string, head: string, day: number) => talk(threadId, [part(head)], at(day));

  it("moves a conversation with a new reply to the top, without a copy or a gap", () => {
    const previous = [row("a", "a1", 9), row("b", "b1", 8), row("c", "c1", 7), row("d", "d1", 6)];
    const page = [row("d", "d2", 10), row("a", "a1", 9), row("b", "b1", 8)];
    const merged = mergeFirstPage(previous, page, true);
    expect(merged.items.map((item) => item.id)).toEqual(["d2", "a1", "b1", "c1"]);
    expect(merged.arrived).toBe(1);
  });

  it("doesn't announce a conversation that only lost its newest message", () => {
    const previous = [row("a", "a2", 9), row("b", "b1", 7)];
    const page = [row("a", "a1", 8), row("b", "b1", 7)];
    expect(mergeFirstPage(previous, page, false).arrived).toBe(0);
  });
});

describe("which lists hold conversations", () => {
  const query = (url: string) => listQuery(readScope(new URLSearchParams(url))).get("conversations");
  it("groups folders, labels and their Unread filter, never search results", () => {
    expect(query("")).toBe("1");
    expect(query("folder=SENT")).toBe("1");
    expect(query("label=Receipts")).toBe("1");
    expect(query("search=in:inbox is:unread")).toBe("1");
    expect(query("search=invoice")).toBeNull();
    expect(query("search=in:inbox invoice")).toBeNull();
  });
});
