import { describe, expect, it } from "vitest";
import {
  replyBodyHtml,
  replyRecipients,
  replySubject,
  type ParentForReply,
} from "@/modules/drafts/domain/reply-content";
import { sanitizeComposedHtml } from "@/modules/mail-content";

const parent: ParentForReply = {
  fromAddress: "ada@example.com",
  fromName: "Ada Lovelace",
  subject: "The engine notes",
  textBody: "First line\nsecond line\n\n<b>Not bold</b> & more",
  sentAt: new Date("2026-03-04T23:30:00Z"),
  recipients: [
    { type: "TO", address: "hello@shop.example", displayName: null },
    { type: "TO", address: "grace@example.net", displayName: "Grace Hopper" },
    { type: "CC", address: "Hello@shop.example" },
    { type: "CC", address: "charles@example.org" },
    { type: "CC", address: "ada@example.com" },
  ],
};

describe("reply and forward subjects", () => {
  it("adds one Re: or Fwd: and never doubles it", () => {
    expect(replySubject("Plans", "reply")).toBe("Re: Plans");
    expect(replySubject("re: Plans", "replyAll")).toBe("re: Plans");
    expect(replySubject("Plans", "forward")).toBe("Fwd: Plans");
    expect(replySubject("FWD: Plans", "forward")).toBe("FWD: Plans");
    expect(replySubject(null, "reply")).toBe("Re:");
  });
});

describe("reply recipients", () => {
  it("replies to the sender, leaving out the replying address", () => {
    expect(replyRecipients(parent, "reply", "hello@shop.example")).toEqual([
      { type: "TO", address: "ada@example.com" },
    ]);
  });

  it("replies all to the sender and To, and Cc as Cc, without repeats", () => {
    expect(replyRecipients(parent, "replyAll", "HELLO@shop.example")).toEqual([
      { type: "TO", address: "ada@example.com" },
      { type: "TO", address: "grace@example.net" },
      { type: "CC", address: "charles@example.org" },
    ]);
  });

  it("goes to the Reply-To address when the original names one", () => {
    const withReplyTo = {
      ...parent,
      recipients: [...parent.recipients, { type: "REPLY_TO", address: "list@example.com" }],
    };
    expect(replyRecipients(withReplyTo, "reply", "hello@shop.example")).toEqual([
      { type: "TO", address: "list@example.com" },
    ]);
    expect(
      replyRecipients(withReplyTo, "replyAll", "hello@shop.example").map((entry) => entry.address),
    ).toEqual(["list@example.com", "grace@example.net", "charles@example.org", "ada@example.com"]);
  });

  it("starts a forward with nobody", () => {
    expect(replyRecipients(parent, "forward", "hello@shop.example")).toEqual([]);
  });
});

describe("the quoted original", () => {
  it("quotes a reply under an attribution line in the reader's time zone", () => {
    const html = replyBodyHtml(parent, "reply", "Asia/Kolkata");
    expect(html).toBe(
      "<p></p><p>On Mar 5, 2026, 5:00 AM, Ada Lovelace &lt;ada@example.com&gt; wrote:</p>" +
        "<blockquote><p>First line<br>second line</p><p>&lt;b&gt;Not bold&lt;/b&gt; &amp; more</p></blockquote>",
    );
    // What the composer stores keeps the quote as it is.
    expect(sanitizeComposedHtml(html)).toContain("<blockquote><p>First line<br />second line</p>");
  });

  it("falls back to UTC for a time zone it doesn't know", () => {
    expect(replyBodyHtml(parent, "reply", "Mars/Olympus")).toContain("Mar 4, 2026, 11:30 PM");
  });

  it("forwards the original under its headers", () => {
    const html = replyBodyHtml(parent, "forward", "UTC");
    expect(html).toBe(
      "<p></p><p>---------- Forwarded message ----------<br>" +
        "From: Ada Lovelace &lt;ada@example.com&gt;<br>" +
        "Date: Mar 4, 2026, 11:30 PM<br>" +
        "Subject: The engine notes<br>" +
        "To: hello@shop.example, Grace Hopper &lt;grace@example.net&gt;<br>" +
        "Cc: Hello@shop.example, charles@example.org, ada@example.com</p>" +
        "<p>First line<br>second line</p><p>&lt;b&gt;Not bold&lt;/b&gt; &amp; more</p>",
    );
  });

  it("keeps an empty quote when the original has no text", () => {
    expect(replyBodyHtml({ ...parent, textBody: null }, "reply", "UTC")).toMatch(
      /<blockquote><p><\/p><\/blockquote>$/,
    );
    expect(replyBodyHtml({ ...parent, subject: null }, "forward", "UTC")).toContain(
      "Subject: (no subject)",
    );
  });
});
