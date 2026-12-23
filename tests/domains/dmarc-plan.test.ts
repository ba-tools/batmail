import { describe, expect, it } from "vitest";
import { CloudflareDnsProvider } from "@/platform/email-providers/cloudflare/cloudflare-dns-provider";
import { dmarcPolicy, dmarcWith, isDmarcValue, type DnsRecordChange } from "@/platform/email-providers/dns-provider";
import type { ProviderDnsRecord } from "@/platform/email-providers/mail-provider";
import { SUGGESTED_DMARC, SUGGESTED_DMARC_NO_SENDING } from "@/modules/domains/domain/auth-health";
import { ACCOUNT_ID, fakeCloudflareDns } from "./support/fake-cloudflare-dns";

// "Update DNS" brings DMARC with the providers' records: it adds one where
// there is none, raises a watching one (p=none) keeping its other tags, and
// leaves anything stricter, or anything it can't safely read, as it is.

const dkim: ProviderDnsRecord = {
  record: "DKIM",
  name: "resend._domainkey.example.org",
  type: "TXT",
  value: "p=MIGfMA0GCSqGSIb3DQEBAQUAA4GN",
  ttl: null,
  priority: null,
  status: "PENDING",
};

const dmarc = (value: string): ProviderDnsRecord => ({
  record: "DMARC",
  name: "_dmarc.example.org",
  type: "TXT",
  value,
  ttl: null,
  priority: null,
  status: "UNKNOWN",
});

async function update(
  zone: Parameters<typeof fakeCloudflareDns>[1],
  asked: string = SUGGESTED_DMARC,
) {
  const cloudflare = fakeCloudflareDns("example.org", zone);
  const dns = new CloudflareDnsProvider("token", ACCOUNT_ID, cloudflare.fetchImpl);
  const records = [dkim, dmarc(asked)];
  const preview = await dns.preview("example.org", records);
  const changes: DnsRecordChange[] = [];
  const applied = await dns.reconcile("example.org", records, async (change) => {
    changes.push(change);
  });
  const live = cloudflare.zone.filter((record) => record.name === "_dmarc.example.org").map((record) => record.content);
  const planned = preview.records.find((record) => record.name === "_dmarc.example.org");
  return { preview, applied, planned, changes, live };
}

describe("reading a DMARC record", () => {
  it("knows one by its version tag, quoted or not", () => {
    expect(isDmarcValue("v=DMARC1; p=none")).toBe(true);
    expect(isDmarcValue('"v=DMARC1;p=reject"')).toBe(true);
    expect(isDmarcValue("v=spf1 -all")).toBe(false);
  });

  it("reads its policy", () => {
    expect(dmarcPolicy("v=DMARC1; p=Quarantine; sp=none")).toBe("quarantine");
    expect(dmarcPolicy("v=DMARC1; sp=none")).toBeNull();
  });

  it("raises only p=none, keeping every other tag as written", () => {
    expect(dmarcWith("v=DMARC1; p=none; rua=mailto:dmarc@example.org; sp=none", SUGGESTED_DMARC)).toBe(
      "v=DMARC1; p=quarantine; rua=mailto:dmarc@example.org; sp=none",
    );
    expect(dmarcWith("v=DMARC1;P=None ;pct=100", SUGGESTED_DMARC_NO_SENDING)).toBe("v=DMARC1;p=reject ;pct=100");
    expect(dmarcWith("v=DMARC1; p=quarantine", SUGGESTED_DMARC_NO_SENDING)).toBeNull();
    expect(dmarcWith("v=DMARC1; p=none", "v=DMARC1; p=none")).toBeNull();
  });
});

describe("DMARC in Update DNS", () => {
  it("adds p=quarantine for a domain that sends when there is no DMARC record", async () => {
    const { planned, changes, live } = await update([]);
    expect(planned).toMatchObject({ action: "CREATE", type: "TXT", content: "v=DMARC1; p=quarantine" });
    expect(live).toEqual(["v=DMARC1; p=quarantine"]);
    expect(changes.find((change) => change.name === "_dmarc.example.org")).toMatchObject({ action: "CREATED" });
  });

  it("adds p=reject for a domain that only receives", async () => {
    const { planned, live } = await update([], SUGGESTED_DMARC_NO_SENDING);
    expect(planned).toMatchObject({ action: "CREATE", content: "v=DMARC1; p=reject" });
    expect(live).toEqual(["v=DMARC1; p=reject"]);
  });

  it("raises p=none, shows the record before, and keeps its reports address and quotes", async () => {
    const before = '"v=DMARC1; p=none; rua=mailto:reports@example.org"';
    const { planned, changes, live } = await update([{ type: "TXT", name: "_dmarc.example.org", content: before }]);
    expect(planned).toMatchObject({
      action: "UPDATE",
      before,
      content: '"v=DMARC1; p=quarantine; rua=mailto:reports@example.org"',
    });
    expect(live).toEqual(['"v=DMARC1; p=quarantine; rua=mailto:reports@example.org"']);
    // Kept, so removing the domain puts the owner's record back.
    expect(changes.find((change) => change.name === "_dmarc.example.org")).toMatchObject({
      action: "MODIFIED",
      contentBefore: before,
    });
  });

  it("raises p=none without a reports address too", async () => {
    const { planned, live } = await update([{ type: "TXT", name: "_dmarc.example.org", content: "v=DMARC1; p=none" }]);
    expect(planned).toMatchObject({ action: "UPDATE", before: "v=DMARC1; p=none" });
    expect(live).toEqual(["v=DMARC1; p=quarantine"]);
  });

  it("leaves a stricter record alone, even one less strict than asked", async () => {
    for (const content of ["v=DMARC1; p=reject", "v=DMARC1; p=quarantine; pct=50"]) {
      const { planned, live } = await update([{ type: "TXT", name: "_dmarc.example.org", content }], SUGGESTED_DMARC_NO_SENDING);
      expect(planned).toMatchObject({ action: "UNCHANGED", content });
      expect(planned?.before).toBeUndefined();
      expect(live).toEqual([content]);
    }
  });

  it("leaves out what it can't safely change: two records, no valid policy, a CNAME, a delegated name", async () => {
    const zones: Array<Parameters<typeof fakeCloudflareDns>[1]> = [
      [
        { type: "TXT", name: "_dmarc.example.org", content: "v=DMARC1; p=none" },
        { type: "TXT", name: "_dmarc.example.org", content: "v=DMARC1; p=reject" },
      ],
      [{ type: "TXT", name: "_dmarc.example.org", content: "v=DMARC1; rua=mailto:reports@example.org" }],
      [{ type: "CNAME", name: "_dmarc.example.org", content: "example-org.dmarc.example.net" }],
      [{ type: "NS", name: "_dmarc.example.org", content: "ns1.example.net" }],
    ];
    for (const zone of zones) {
      const { preview, applied, planned, live } = await update(zone);
      expect(planned).toBeUndefined();
      // The rest of the update still goes ahead.
      expect(preview.records.map((record) => record.action)).toEqual(["CREATE"]);
      expect(applied.records.map((record) => record.action)).toEqual(["CREATE"]);
      expect(live).toEqual(zone.map((record) => record.content));
    }
  });

  it("treats a record that is already the one asked for as right", async () => {
    const { planned } = await update([{ type: "TXT", name: "_dmarc.example.org", content: "v=DMARC1; p=quarantine" }]);
    expect(planned).toMatchObject({ action: "UNCHANGED" });
  });
});
