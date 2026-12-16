import { describe, expect, it } from "vitest";
import {
  mailboxDisplayName,
  mailboxInitials,
  normalizedSenderAddress,
  parseMailbox,
} from "@/modules/mailbox/domain/mailbox-address";
import { textPreview } from "@/modules/mailbox/domain/preview";

describe("mailbox address helpers", () => {
  it("splits a display name from its address", () => {
    expect(parseMailbox("Ada Lovelace <ada@example.com>")).toEqual({
      name: "Ada Lovelace",
      address: "ada@example.com",
    });
    expect(parseMailbox('"Hopper, Grace" <Grace@Example.com>')).toEqual({
      name: "Hopper, Grace",
      address: "Grace@Example.com",
    });
    expect(parseMailbox("<only@example.com>")).toEqual({
      name: null,
      address: "only@example.com",
    });
    expect(parseMailbox("bare@example.com")).toEqual({
      name: null,
      address: "bare@example.com",
    });
  });

  it("normalises a sender for comparison, and refuses anything else", () => {
    expect(normalizedSenderAddress("Ada <Ada@Example.COM>")).toBe(
      "ada@example.com",
    );
    expect(normalizedSenderAddress("not an address")).toBeNull();
    expect(normalizedSenderAddress("a@b@c")).toBeNull();
    expect(normalizedSenderAddress("Two <a@x.example>, <b@y.example>")).toBeNull();
    expect(normalizedSenderAddress(`${"a".repeat(320)}@x.example`)).toBeNull();
  });

  it("shows a name, else the address, and short initials", () => {
    expect(mailboxDisplayName("Ada Lovelace <ada@example.com>")).toBe(
      "Ada Lovelace",
    );
    expect(mailboxDisplayName("ada@example.com")).toBe("ada@example.com");
    expect(mailboxInitials("Ada Lovelace <ada@example.com>")).toBe("AL");
    expect(mailboxInitials("grace@example.com")).toBe("GE");
    expect(mailboxInitials("")).toBe("?");
  });

  it("previews are one short line, never a full body", () => {
    expect(textPreview(null)).toBeNull();
    expect(textPreview("  \n ")).toBeNull();
    expect(textPreview("Hello\n\n  there")).toBe("Hello there");
    const preview = textPreview("word ".repeat(200));
    expect(preview!.length).toBeLessThanOrEqual(160);
    expect(preview!.endsWith("…")).toBe(true);
  });
});
