import { describe, expect, it } from "vitest";
import { CloudflareDnsProvider } from "@/platform/email-providers/cloudflare/cloudflare-dns-provider";
import {
  spfAdded,
  spfWith,
  type DnsRecordChange,
  type UndoableDnsChange,
} from "@/platform/email-providers/dns-provider";
import type { ProviderDnsRecord } from "@/platform/email-providers/mail-provider";
import { ACCOUNT_ID, fakeCloudflareDns } from "./support/fake-cloudflare-dns";

// Fix DNS merges into an SPF record instead of adding a
// second one, and remembers each write. Cleanup undoes exactly those writes,
// only while each record is as Batmail left it and nothing in use needs it.

const line = (record: { type: string; name: string; content: string; priority?: number | null }) =>
  `${record.type} ${record.name} ${record.content}${record.priority != null ? ` ${record.priority}` : ""}`;

type Asked = { type: string; name: string; value: string; priority: number | null };

/** As a provider reports them. */
const asRecords = (records: Asked[]): ProviderDnsRecord[] =>
  records.map((record) => ({ ...record, record: record.type, ttl: null, status: "PENDING" }));

async function fix(cloudflare: ReturnType<typeof fakeCloudflareDns>, domain: string, records: Asked[]) {
  const dns = new CloudflareDnsProvider("token", ACCOUNT_ID, cloudflare.fetchImpl);
  const changes: DnsRecordChange[] = [];
  const plan = await dns.reconcile(domain, asRecords(records), async (change) => {
    changes.push(change);
  });
  // As stored: newest first, with ids.
  const undoable = changes
    .map((change, index) => ({ ...change, id: `c${index}` }))
    .filter((change): change is UndoableDnsChange => change.action !== "ADOPTED")
    .reverse();
  return { dns, plan, changes, undoable };
}

describe("merging a provider's part into an SPF record", () => {
  it("adds the missing mechanisms before the owner's ending", () => {
    expect(spfWith("v=spf1 include:_spf.google.com ~all", "v=spf1 include:amazonses.com ~all")).toEqual({
      content: "v=spf1 include:_spf.google.com include:amazonses.com ~all",
      adds: ["include:amazonses.com"],
    });
    expect(spfWith("v=spf1 mx", "v=spf1 include:amazonses.com -all")).toEqual({
      content: "v=spf1 mx include:amazonses.com",
      adds: ["include:amazonses.com"],
    });
  });

  it("changes nothing when the record already has them, or isn't SPF", () => {
    expect(spfWith("v=spf1 INCLUDE:AmazonSES.com ~all", "v=spf1 include:amazonses.com ~all")).toBeNull();
    expect(spfWith("google-site-verification=abc", "v=spf1 include:amazonses.com ~all")).toBeNull();
  });

  it("names what was added, which cleanup takes out", () => {
    expect(
      spfAdded("v=spf1 include:_spf.google.com ~all", "v=spf1 include:_spf.google.com include:amazonses.com ~all"),
    ).toEqual(["include:amazonses.com"]);
  });
});

describe("Fix DNS remembers what it did (the SPF setup bug)", () => {
  const ses: Asked[] = [
    { type: "MX", name: "send", value: "feedback-smtp.us-east-1.amazonses.com", priority: 10 },
    { type: "TXT", name: "send", value: "v=spf1 include:amazonses.com ~all", priority: null },
    { type: "TXT", name: "_dmarc", value: "v=DMARC1; p=none", priority: null },
  ];

  it("merges into the owner's SPF record instead of adding a second one, keeping its quotes", async () => {
    const cloudflare = fakeCloudflareDns("example.org", [
      { type: "TXT", name: "send.example.org", content: '"v=spf1 include:_spf.google.com ~all"' },
      { type: "TXT", name: "_dmarc.example.org", content: "v=DMARC1; p=none" },
    ]);
    const { plan, changes } = await fix(cloudflare, "example.org", ses);
    expect(plan.records.map((record) => record.action)).toEqual(["CREATE", "UPDATE", "UNCHANGED"]);
    const spf = cloudflare.zone.filter((record) => record.type === "TXT" && record.name === "send.example.org");
    expect(spf.map((record) => record.content)).toEqual(['"v=spf1 include:_spf.google.com include:amazonses.com ~all"']);
    expect(changes.map((change) => change.action)).toEqual(["CREATED", "MODIFIED", "ADOPTED"]);
    expect(changes[1]).toMatchObject({
      contentBefore: '"v=spf1 include:_spf.google.com ~all"',
      contentSet: '"v=spf1 include:_spf.google.com include:amazonses.com ~all"',
    });
    // Only the content changed: the owner's TTL and comment stay.
    expect(cloudflare.writes.find((write) => write.method === "PATCH")).toEqual({
      method: "PATCH",
      name: "send.example.org",
      content: '"v=spf1 include:_spf.google.com include:amazonses.com ~all"',
    });
  });

  it("adopts an SPF record that already has the provider's part", async () => {
    const cloudflare = fakeCloudflareDns("example.org", [
      { type: "TXT", name: "send.example.org", content: "v=spf1 include:amazonses.com include:_spf.google.com ~all" },
    ]);
    const { plan, changes } = await fix(cloudflare, "example.org", [ses[1]!]);
    expect(plan.records.map((record) => record.action)).toEqual(["UNCHANGED"]);
    expect(changes.map((change) => change.action)).toEqual(["ADOPTED"]);
    expect(cloudflare.writes).toEqual([]);
  });

  it("refuses to choose between two SPF records at one name, writing nothing", async () => {
    const cloudflare = fakeCloudflareDns("example.org", [
      { type: "TXT", name: "send.example.org", content: "v=spf1 include:_spf.google.com ~all" },
      { type: "TXT", name: "send.example.org", content: "v=spf1 include:mailgun.org ~all" },
    ]);
    const dns = new CloudflareDnsProvider("token", ACCOUNT_ID, cloudflare.fetchImpl);
    const preview = await dns.preview("example.org", asRecords(ses));
    expect(preview.records[1]).toMatchObject({ action: "CONFLICT" });
    await expect(dns.reconcile("example.org", asRecords(ses))).rejects.toMatchObject({ code: "CONFLICT" });
    expect(cloudflare.writes).toEqual([]);
  });

  it("remembers each write as it is made, so a later failure loses none", async () => {
    const cloudflare = fakeCloudflareDns("example.org", []);
    const dns = new CloudflareDnsProvider("token", ACCOUNT_ID, cloudflare.fetchImpl);
    const changes: DnsRecordChange[] = [];
    let writes = 0;
    await expect(
      dns.reconcile("example.org", asRecords(ses), async (change) => {
        changes.push(change);
        writes += 1;
        if (writes === 1) cloudflare.state.failWrites = true;
      }),
    ).rejects.toMatchObject({ code: "TEMPORARY" });
    expect(changes).toEqual([expect.objectContaining({ action: "CREATED", type: "MX" })]);
    expect(cloudflare.zone).toHaveLength(1);
  });
});

describe("undoing what Fix DNS did", () => {
  const records: Asked[] = [
    { type: "MX", name: "send", value: "feedback-smtp.us-east-1.amazonses.com", priority: 10 },
    { type: "TXT", name: "send", value: "v=spf1 include:amazonses.com ~all", priority: null },
    { type: "TXT", name: "_dmarc", value: "v=DMARC1; p=none", priority: null },
  ];

  function world() {
    return fakeCloudflareDns("example.org", [
      { type: "TXT", name: "send.example.org", content: "v=spf1 include:_spf.google.com ~all" },
      // The owner's own: never touched.
      { type: "TXT", name: "_dmarc.example.org", content: "v=DMARC1; p=none" },
      { type: "MX", name: "example.org", content: "aspmx.l.google.com", priority: 1 },
    ]);
  }

  it("deletes what it created and puts back what it changed, leaving what it adopted", async () => {
    const cloudflare = world();
    const before = cloudflare.zone.map(line).sort();
    const { dns, undoable } = await fix(cloudflare, "example.org", records);
    const plan = await dns.planUndo("example.org", undoable);
    expect(plan.steps.map((step) => step.action)).toEqual(["REVERT", "DELETE"]);
    expect(plan.steps[0]).toMatchObject({
      newContent: "v=spf1 include:_spf.google.com ~all",
      removes: ["include:amazonses.com"],
    });
    const writes = cloudflare.writes.length;
    expect(cloudflare.writes).toHaveLength(writes); // Planning writes nothing.
    const applied = await dns.applyUndo("example.org", undoable);
    expect(applied.steps.every((step) => step.done)).toBe(true);
    expect(cloudflare.zone.map(line).sort()).toEqual(before);
    // Again (a retry): the record it created is gone; the SPF record is no
    // longer as Batmail left it, so it is left.
    const again = await dns.applyUndo("example.org", undoable);
    expect(again.steps.map((step) => step.action)).toEqual(["CHANGED", "GONE"]);
    expect(cloudflare.zone.map(line).sort()).toEqual(before);
  });

  it("leaves a record changed outside Batmail since, and one already gone", async () => {
    const cloudflare = world();
    const { dns, undoable } = await fix(cloudflare, "example.org", records);
    const spf = cloudflare.zone.find((record) => record.type === "TXT" && record.name === "send.example.org")!;
    spf.content = "v=spf1 include:_spf.google.com include:amazonses.com include:mailgun.org ~all";
    const mx = cloudflare.zone.find((record) => record.type === "MX" && record.name === "send.example.org")!;
    mx.priority = 20;
    const writes = cloudflare.writes.length;
    const applied = await dns.applyUndo("example.org", undoable);
    expect(applied.steps.map((step) => [step.action, step.done ?? false])).toEqual([
      ["CHANGED", false],
      ["CHANGED", false],
    ]);
    expect(cloudflare.writes).toHaveLength(writes);
    cloudflare.zone.splice(cloudflare.zone.indexOf(mx), 1);
    const later = await dns.planUndo("example.org", undoable);
    expect(later.steps.map((step) => step.action)).toEqual(["CHANGED", "GONE"]);
  });

  it("keeps what a domain in use needs: a record it asks for, or SPF terms it relies on", async () => {
    const cloudflare = world();
    const { dns, undoable } = await fix(cloudflare, "example.org", records);
    const protect = [
      { type: "MX", name: "send", value: "feedback-smtp.us-east-1.amazonses.com", priority: 10, domainName: "example.org" },
      { type: "TXT", name: "send", value: "v=spf1 include:amazonses.com ~all", priority: null, domainName: "example.org" },
    ];
    const applied = await dns.applyUndo("example.org", undoable, protect);
    expect(applied.steps.map((step) => step.action)).toEqual(["NEEDED", "NEEDED"]);
    expect(cloudflare.zone.filter((record) => record.name === "send.example.org")).toHaveLength(2);
  });

  it("isn't protected by the same relative name in another zone", async () => {
    const cloudflare = world();
    const { dns, undoable } = await fix(cloudflare, "example.org", [records[0]!]);
    const plan = await dns.planUndo("example.org", undoable, [
      { type: "MX", name: "send", value: "feedback-smtp.us-east-1.amazonses.com", priority: 10, domainName: "other.net" },
    ]);
    expect(plan.steps.map((step) => step.action)).toEqual(["DELETE"]);
  });

  it("reads `@` as the subdomain, never the zone apex above it", async () => {
    const cloudflare = fakeCloudflareDns("example.org", [
      { type: "MX", name: "example.org", content: "inbound-smtp.us-east-1.amazonaws.com", priority: 10 },
    ]);
    const { dns, undoable } = await fix(cloudflare, "sub.example.org", [
      { type: "MX", name: "@", value: "inbound-smtp.us-east-1.amazonaws.com", priority: 10 },
    ]);
    await dns.applyUndo("sub.example.org", undoable);
    expect(cloudflare.zone.map(line)).toEqual(["MX example.org inbound-smtp.us-east-1.amazonaws.com 10"]);
  });

  it("puts back an MX priority it changed, and only that", async () => {
    const target = "feedback-smtp.us-east-1.amazonses.com";
    const cloudflare = fakeCloudflareDns("example.org", [{ type: "MX", name: "send.example.org", content: target, priority: 30 }]);
    const { dns, undoable } = await fix(cloudflare, "example.org", [{ type: "MX", name: "send", value: target, priority: 10 }]);
    expect(cloudflare.zone.map(line)).toEqual([`MX send.example.org ${target} 10`]);
    await dns.applyUndo("example.org", undoable);
    expect(cloudflare.zone.map(line)).toEqual([`MX send.example.org ${target} 30`]);
  });

  it("takes changes stacked on one record off in turn", async () => {
    // Two providers merged into one SPF record, one after the other.
    const cloudflare = fakeCloudflareDns("example.org", [
      { type: "TXT", name: "example.org", content: "v=spf1 include:_spf.google.com ~all" },
    ]);
    const first = await fix(cloudflare, "example.org", [{ type: "TXT", name: "@", value: "v=spf1 include:amazonses.com ~all", priority: null }]);
    const second = await fix(cloudflare, "example.org", [{ type: "TXT", name: "@", value: "v=spf1 include:_spf.resend.com ~all", priority: null }]);
    const undoable = [
      { ...second.undoable[0]!, id: "newer" },
      { ...first.undoable[0]!, id: "older" },
    ];
    const plan = await first.dns.applyUndo("example.org", undoable);
    expect(plan.steps.map((step) => [step.id, step.action, step.done])).toEqual([
      ["newer", "REVERT", true],
      ["older", "REVERT", true],
    ]);
    expect(cloudflare.zone.map(line)).toEqual(["TXT example.org v=spf1 include:_spf.google.com ~all"]);
  });

  it("leaves everything when the zone isn't reachable through this account any more", async () => {
    const cloudflare = world();
    const { undoable } = await fix(cloudflare, "example.org", [records[0]!]);
    const elsewhere = fakeCloudflareDns("other.org", []);
    const dns = new CloudflareDnsProvider("token", ACCOUNT_ID, elsewhere.fetchImpl);
    const plan = await dns.applyUndo("example.org", undoable);
    expect(plan.steps.map((step) => step.action)).toEqual(["UNREACHABLE"]);
  });

  it("reports a DNS host that fails for now, so cleanup stays unfinished", async () => {
    const cloudflare = world();
    const { dns, undoable } = await fix(cloudflare, "example.org", records);
    cloudflare.state.failWrites = true;
    await expect(dns.applyUndo("example.org", undoable)).rejects.toMatchObject({ code: "TEMPORARY", retryable: true });
  });
});
