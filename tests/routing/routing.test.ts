import { describe, expect, it } from "vitest";
import {
  forwardBlock,
  forwardChain,
  forwardMark,
  planRouting,
  recipientPatternMatches,
  routeRecipient,
  wordsMatch,
  type RoutingConfig,
  type RoutingRuleInput,
} from "@/modules/routing/domain/routing";
import { forwardSenderName } from "@/modules/routing/infrastructure/forward-message";

// routing decided in one pure function, used by the worker and by the
// admin "try an address" check.

const hello = "acc-hello";
const sales = "acc-sales";
const off = "acc-turned-off";

function config(overrides: Partial<RoutingConfig> = {}): RoutingConfig {
  return {
    domainName: "bat.example",
    addresses: [
      { id: hello, emailAddress: "hello@bat.example" },
      { id: sales, emailAddress: "sales@bat.example" },
    ],
    aliases: [{ emailAddress: "hi@bat.example", accountId: hello }],
    catchAllAccountId: null,
    rules: [],
    ...overrides,
  };
}

function rule(overrides: Partial<RoutingRuleInput>): RoutingRuleInput {
  return {
    id: overrides.id ?? `rule-${Math.random()}`,
    enabled: true,
    matchRecipient: null,
    matchFrom: null,
    matchSubject: null,
    action: "DELIVER",
    accountId: null,
    forwardTo: null,
    label: null,
    skipInbox: false,
    ...overrides,
  };
}

const mail = (recipients: string[], extra: { from?: string; subject?: string } = {}) => ({
  recipients,
  from: extra.from ?? "Anna Lindqvist <anna@lindqvist.example>",
  subject: extra.subject ?? "Hello",
});

describe("without rules", () => {
  it("goes to the address, then an alias, then the catch-all", () => {
    expect(routeRecipient(config(), "Hello@Bat.Example", mail([]))).toMatchObject({
      outcome: "deliver",
      accountId: hello,
      via: "address",
    });
    expect(routeRecipient(config(), "hi@bat.example", mail([]))).toMatchObject({ accountId: hello, via: "alias" });
    expect(routeRecipient(config(), "nobody@bat.example", mail([]))).toEqual({
      recipient: "nobody@bat.example",
      outcome: "unmatched",
    });
    expect(
      routeRecipient(config({ catchAllAccountId: sales }), "nobody@bat.example", mail([])),
    ).toMatchObject({ accountId: sales, via: "catchAll" });
  });

  it("never routes another domain's address, or to an address no longer in use", () => {
    expect(routeRecipient(config({ catchAllAccountId: sales }), "x@other.example", mail([])).outcome).toBe(
      "unmatched",
    );
    expect(routeRecipient(config({ catchAllAccountId: off }), "nobody@bat.example", mail([])).outcome).toBe(
      "unmatched",
    );
    const orphan = config({ aliases: [{ emailAddress: "old@bat.example", accountId: off }] });
    expect(routeRecipient(orphan, "old@bat.example", mail([])).outcome).toBe("unmatched");
  });

  it("reads a recipient given with a name, as some providers give them", () => {
    expect(routeRecipient(config(), "Hello Desk <HELLO@bat.example>", mail([]))).toMatchObject({
      recipient: "hello@bat.example",
      accountId: hello,
    });
    expect(planRouting(config(), mail(["One <hello@bat.example>", "hello@bat.example"])).routes).toHaveLength(1);
  });

  it("files one copy per address, whichever names it arrived by", () => {
    const plan = planRouting(config(), mail(["hello@bat.example", "hi@bat.example", "sales@bat.example", "x@bat.example"]));
    expect(plan.deliveries).toEqual([
      { accountId: hello, folder: "INBOX", labels: [] },
      { accountId: sales, folder: "INBOX", labels: [] },
    ]);
    expect(plan.routes.map((route) => route.outcome)).toEqual(["deliver", "deliver", "deliver", "unmatched"]);
  });
});

describe("rules", () => {
  it("are tried in order, the first that matches deciding; turned-off ones are passed over", () => {
    const rules = [
      rule({ id: "off", enabled: false, action: "REJECT", matchRecipient: "*" }),
      rule({ id: "first", matchRecipient: "hello", label: "First" }),
      rule({ id: "second", matchRecipient: "hel*", label: "Second" }),
    ];
    expect(routeRecipient(config({ rules }), "hello@bat.example", mail([]))).toMatchObject({
      ruleId: "first",
      label: "First",
    });
  });

  it("match the name with *, and every word of the sender or subject in any case", () => {
    expect(recipientPatternMatches("news-*", "news-weekly")).toBe(true);
    expect(recipientPatternMatches("news-*", "news-")).toBe(true);
    expect(recipientPatternMatches("a.b", "axb")).toBe(false);
    expect(recipientPatternMatches("*+bills", "hello+bills")).toBe(true);
    expect(wordsMatch("Invoice  march", "Your MARCH invoice")).toBe(true);
    expect(wordsMatch("invoice april", "Your March invoice")).toBe(false);
    expect(wordsMatch("lindqvist.example", "Anna <anna@lindqvist.example>")).toBe(true);
  });

  it("sort: a label, and past the Inbox to Archive, unless another route keeps it in the Inbox", () => {
    const rules = [
      rule({ id: "news", matchFrom: "newsletter", label: "News", skipInbox: true }),
      rule({ id: "bills", matchSubject: "invoice", label: "Bills" }),
    ];
    const news = planRouting(config({ rules }), mail(["hello@bat.example"], { from: "newsletter@shop.example" }));
    expect(news.deliveries).toEqual([{ accountId: hello, folder: "ARCHIVE", labels: ["News"] }]);
    const both = planRouting(
      config({ rules: [rule({ matchRecipient: "hi", label: "Via hi", skipInbox: true }), ...rules] }),
      mail(["hi@bat.example", "hello@bat.example"], { subject: "Invoice 12" }),
    );
    expect(both.deliveries).toEqual([{ accountId: hello, folder: "INBOX", labels: ["Bills", "Via hi"] }]);
  });

  it("deliver to another address, even a name nobody has (a pattern alias)", () => {
    const rules = [rule({ id: "support", matchRecipient: "support-*", accountId: sales })];
    expect(routeRecipient(config({ rules }), "support-eu@bat.example", mail([]))).toMatchObject({
      outcome: "deliver",
      accountId: sales,
      via: "rule",
      ruleId: "support",
    });
  });

  it("pass over a rule whose address is no longer in use, or one that delivers nowhere", () => {
    const rules = [
      rule({ id: "gone", accountId: off }),
      rule({ id: "nowhere", matchRecipient: "x*" }),
      rule({ id: "kept", label: "Kept" }),
    ];
    expect(routeRecipient(config({ rules }), "hello@bat.example", mail([]))).toMatchObject({ ruleId: "kept" });
    expect(routeRecipient(config({ rules }), "xyz@bat.example", mail([])).outcome).toBe("unmatched");
  });

  it("reject: nothing kept for that recipient", () => {
    const rules = [rule({ id: "spam", action: "REJECT", matchFrom: "casino" })];
    const plan = planRouting(config({ rules }), mail(["hello@bat.example"], { from: "Best Casino <win@casino.example>" }));
    expect(plan.deliveries).toEqual([]);
    expect(plan.routes).toEqual([{ recipient: "hello@bat.example", outcome: "reject", ruleId: "spam" }]);
  });

  it("forward: always kept too, where it would have gone or in the sending address; one forward per rule", () => {
    const forward = rule({ id: "fwd", action: "FORWARD", accountId: sales, forwardTo: "me@gmail.example", matchRecipient: "*" });
    const plan = planRouting(
      config({ rules: [forward] }),
      mail(["hello@bat.example", "hi@bat.example", "nobody@bat.example"]),
    );
    expect(plan.forwards).toEqual([{ ruleId: "fwd", accountId: hello }]);
    expect(plan.deliveries).toEqual([
      { accountId: hello, folder: "INBOX", labels: [] },
      { accountId: sales, folder: "INBOX", labels: [] },
    ]);
    expect(plan.routes[2]).toMatchObject({ outcome: "forward", accountId: sales, via: "rule" });
  });
});

describe("the forwarding-loop guard", () => {
  const installId = "0198b0c0-0000-7000-8000-000000000001";

  it("stops mail this install forwarded before, and chains of three", () => {
    const mark = forwardMark(installId);
    expect(mark).toMatch(/^[0-9a-f]{24}$/);
    expect(forwardMark(installId)).toBe(mark);
    expect(forwardMark("0198b0c0-0000-7000-8000-000000000002")).not.toBe(mark);
    expect(forwardBlock([], installId)).toBeNull();
    expect(forwardBlock(forwardChain({ "x-batmail-forwarded": mark }), installId)).toBe("LOOP");
    const others = ["a", "b", "c"].map((seed) => forwardMark(seed));
    expect(forwardBlock(others.slice(0, 2), installId)).toBeNull();
    expect(forwardBlock(forwardChain({ "X-Batmail-Forwarded": others.join(", ") }), installId)).toBe(
      "TOO_MANY_HOPS",
    );
  });

  it("reads every copy of the header and ignores anything that isn't a mark", () => {
    const [one, two] = ["a", "b"].map((seed) => forwardMark(seed));
    expect(
      forwardChain({ "x-batmail-forwarded": `${one}\n${two}, <script>, 123`, subject: one }),
    ).toEqual([one, two]);
    expect(forwardChain(null)).toEqual([]);
  });

  it("names the forward after its writer, safely", () => {
    const account = { emailAddress: "hello@bat.example", displayName: "Bat Labs" };
    expect(forwardSenderName('"Anna Lindqvist" <anna@lindqvist.example>', account)).toBe(
      "Anna Lindqvist via Bat Labs",
    );
    expect(forwardSenderName("anna@lindqvist.example", { ...account, displayName: null })).toBe(
      "anna@lindqvist.example via hello@bat.example",
    );
    expect(forwardSenderName('"Evil, <x>" <e@x.example>', account)).not.toMatch(/[<>,"]/);
  });
});
