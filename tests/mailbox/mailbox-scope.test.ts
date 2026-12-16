import { describe, expect, it } from "vitest";
import {
  folderHref,
  mailboxHref,
  readOpenMessage,
  readScope,
} from "@/components/mail/mailbox-scope";

const params = (query: string) => new URLSearchParams(query);

describe("mailbox scope in the URL", () => {
  it("defaults to the Inbox of every address", () => {
    expect(readScope(params(""))).toEqual({
      folder: "INBOX",
      drafts: false,
      accountId: null,
      domainId: null,
      label: null,
      search: null,
    });
  });

  it("reads folders, drafts, labels, address and domain scope", () => {
    expect(readScope(params("folder=sent&accountId=a1")).folder).toBe("SENT");
    // Spam is a folder; an unknown one still means the Inbox.
    expect(readScope(params("folder=SPAM")).folder).toBe("SPAM");
    expect(readScope(params("folder=JUNK")).folder).toBe("INBOX");
    expect(readScope(params("view=drafts")).drafts).toBe(true);
    expect(readScope(params("view=drafts")).folder).toBeNull();
    expect(readScope(params("label=Receipts")).folder).toBeNull();
    // An address is narrower than its domain.
    expect(readScope(params("accountId=a1&domainId=d1")).domainId).toBeNull();
    expect(readScope(params("search=%20engine%20")).search).toBe("engine");
  });

  it("round-trips a scope with an open message", () => {
    const href = mailboxHref(
      { folder: "TRASH", accountId: "a1", search: "notes" },
      { messageId: "m1", accountId: "a1" },
    );
    const parsed = params(href.slice(2));
    expect(readScope(parsed)).toMatchObject({
      folder: "TRASH",
      accountId: "a1",
      search: "notes",
    });
    expect(readOpenMessage(parsed)).toEqual({ messageId: "m1", accountId: "a1" });
    expect(mailboxHref({ folder: "INBOX" })).toBe("/");
  });

  it("keeps the address scope when moving between folders", () => {
    const scope = readScope(params("accountId=a1&search=x&label=y"));
    expect(folderHref(scope, "SENT")).toBe("/?folder=SENT&accountId=a1");
    expect(folderHref(scope, "DRAFTS")).toBe("/?view=drafts&accountId=a1");
  });
});
