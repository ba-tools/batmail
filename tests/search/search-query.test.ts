import { describe, expect, it } from "vitest";
import {
  formatSearchQuery,
  hasSearchCriteria,
  likeContains,
  parseSearchQuery,
  startOfDayIn,
} from "@/modules/search/domain/search-query";
import { prefixTsQuery } from "@/modules/mailbox/infrastructure/mailbox-service";
import { readScope, mailboxHref } from "@/components/mail/mailbox-scope";

describe("the search box", () => {
  it("reads words, phrases and every operator", () => {
    const parsed = parseSearchQuery(
      'invoice "warehouse lease" from:anna to:"Billing Desk" address:hello@x.example has:attachment ' +
        'in:archive is:unread is:starred label:"Team plans" after:2026-11-01 before:2026-12-01',
    );
    expect(parsed).toEqual({
      words: ["invoice"],
      phrases: ["warehouse lease"],
      from: ["anna"],
      to: ["Billing Desk"],
      addresses: ["hello@x.example"],
      labels: ["Team plans"],
      hasAttachment: true,
      unread: true,
      starred: true,
      folder: "ARCHIVE",
      after: "2026-11-01",
      before: "2026-12-01",
    });
    expect(hasSearchCriteria(parsed)).toBe(true);
    expect(hasSearchCriteria(parseSearchQuery("   "))).toBe(false);
  });

  it("searches anything it doesn't understand as text", () => {
    expect(parseSearchQuery("subject:hello in:nowhere after:yesterday has:dog after:2026-02-30")).toMatchObject({
      words: ["subject:hello", "in:nowhere", "after:yesterday", "has:dog", "after:2026-02-30"],
      folder: null,
      after: null,
      hasAttachment: false,
    });
    // Operators are case-insensitive; values keep their case.
    expect(parseSearchQuery("FROM:Anna IN:Sent")).toMatchObject({ from: ["Anna"], folder: "SENT" });
  });

  it("writes a parsed search back as the same search", () => {
    const query =
      'from:anna to:"Billing Desk" label:"Team plans" has:attachment in:trash after:2026-11-01 "warehouse lease" invoice';
    expect(formatSearchQuery(parseSearchQuery(query))).toBe(query);
    expect(parseSearchQuery(formatSearchQuery(parseSearchQuery(query)))).toEqual(parseSearchQuery(query));
  });

  it("bounds what it reads", () => {
    const long = `${"word ".repeat(200)}`;
    expect(parseSearchQuery(long).words.length).toBeLessThanOrEqual(32);
    expect(parseSearchQuery(`from:${"a".repeat(600)}`).from[0].length).toBeLessThanOrEqual(254);
  });

  it("makes LIKE wildcards literal", () => {
    expect(likeContains("100%_off\\")).toBe("%100\\%\\_off\\\\%");
  });

  it("turns lexemes into an escaped prefix query", () => {
    expect(prefixTsQuery(["invo", "anna"])).toBe("'invo':* & 'anna':*");
    expect(prefixTsQuery(["it's", "a\\b"])).toBe("'it''s':* & 'a\\\\b':*");
    expect(prefixTsQuery([])).toBeNull();
  });

  it("starts a day in the reader's time zone", () => {
    expect(startOfDayIn("2026-12-02", "Asia/Kolkata").toISOString()).toBe("2026-12-01T18:30:00.000Z");
    expect(startOfDayIn("2026-12-02", "America/New_York").toISOString()).toBe("2026-12-02T05:00:00.000Z");
    // A daylight-saving change on that very day (New York, 8 Mar 2026).
    expect(startOfDayIn("2026-03-08", "America/New_York").toISOString()).toBe("2026-03-08T05:00:00.000Z");
    expect(startOfDayIn("2026-12-02", "Not/AZone").toISOString()).toBe("2026-12-02T00:00:00.000Z");
    expect(startOfDayIn("2026-12-02", null).toISOString()).toBe("2026-12-02T00:00:00.000Z");
  });

  it("searches all mail but Trash unless a folder is named, and keeps that in the URL", () => {
    const params = (href: string) => new URL(href, "https://bat.example").searchParams;
    expect(readScope(params("/?search=invoice")).folder).toBeNull();
    expect(readScope(params("/")).folder).toBe("INBOX");
    expect(readScope(params("/?folder=archive")).folder).toBe("ARCHIVE");
    expect(readScope(params("/?folder=starred")).folder).toBe("STARRED");
    const inboxSearch = mailboxHref({ folder: "INBOX", search: "invoice" });
    expect(readScope(params(inboxSearch))).toMatchObject({ folder: "INBOX", search: "invoice" });
  });
});
