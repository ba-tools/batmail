import { describe, expect, it } from "vitest";
import { mergeFirstPage } from "@/components/mail/use-message-list";
import type { MailListItem } from "@/components/mail/types";

function item(id: string, accountId = "a1"): MailListItem {
  return {
    id,
    accountId,
    direction: "inbound",
    fromAddress: "x@example.com",
    toAddresses: [],
    ccAddresses: [],
    bccAddresses: [],
    subject: id,
    preview: null,
    hasAttachments: false,
    isRead: true,
    isStarred: false,
    labels: [],
    createdAt: "2026-11-14T00:00:00.000Z",
    folder: "INBOX",
    threadId: "t",
    account: null,
    delivery: null,
  };
}
const ids = (items: MailListItem[]) => items.map((entry) => entry.id);

describe("live updates merge into the loaded list", () => {
  it("adds new mail on top and keeps older pages the reader loaded", () => {
    const previous = ["m5", "m4", "m3", "m2", "m1"].map((id) => item(id));
    const page = ["m6", "m5", "m4"].map((id) => item(id));
    const merged = mergeFirstPage(previous, page, true);
    expect(ids(merged.items)).toEqual(["m6", "m5", "m4", "m3", "m2", "m1"]);
    expect(merged.arrived).toBe(1);
    expect(merged.keptOlder).toBe(true);
  });

  it("drops what left the first page and takes fresh state from the server", () => {
    const previous = ["m3", "m2", "m1"].map((id) => item(id));
    const page = [{ ...item("m3"), isRead: false }, item("m1")];
    const merged = mergeFirstPage(previous, page, false);
    expect(ids(merged.items)).toEqual(["m3", "m1"]);
    expect(merged.items[0].isRead).toBe(false);
    expect(merged.arrived).toBe(0);
  });

  it("treats one message in two mailboxes as two items", () => {
    const previous = [item("m1", "a1")];
    const page = [item("m1", "a2"), item("m1", "a1")];
    const merged = mergeFirstPage(previous, page, false);
    expect(merged.items).toHaveLength(2);
    expect(merged.arrived).toBe(1);
  });

  it("announces nothing on the first load", () => {
    expect(mergeFirstPage([], [item("m1")], false).arrived).toBe(0);
  });
});

import { revertChange } from "@/components/mail/use-message-list";

describe("a failed change is undone narrowly", () => {
  it("restores only the fields the change touched, keeping later changes", () => {
    const before = { ...item("m1"), isRead: false, labels: ["Build"] };
    // After the optimistic change (marked read) a live update added a label.
    const current = [{ ...before, isRead: true, labels: ["Build", "Later"] }];
    const { items } = revertChange(current, {
      order: ["a1:m1"],
      originals: [before],
      fields: (now, original) => ({ ...now, isRead: original.isRead }),
    });
    expect(items[0].isRead).toBe(false);
    expect(items[0].labels).toEqual(["Build", "Later"]);
  });

  it("puts back only the rows whose change failed, in their old place", () => {
    const order = ["m4", "m3", "m2", "m1"].map((id) => `a1:${id}`);
    // m3 and m2 were trashed; m3's request saved, m2's failed. m5 arrived since.
    const current = ["m5", "m4", "m1"].map((id) => item(id));
    const { items, reinserted } = revertChange(current, {
      order,
      originals: [item("m2")],
      fields: (now) => now,
    });
    expect(ids(items)).toEqual(["m5", "m4", "m2", "m1"]);
    expect(reinserted).toBe(1);
  });
});
