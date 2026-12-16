import { describe, expect, it } from "vitest";
import {
  absoluteName,
  assessAuthentication,
  SUGGESTED_DMARC,
  SUGGESTED_DMARC_NO_SENDING,
  type DnsLookup,
  type ExpectedRecord,
} from "@/modules/domains/domain/auth-health";

/** A fake DNS: TXT and CNAME answers by name; "fail" means no answer. */
function fakeDns(zone: { txt?: Record<string, string[] | "fail">; cname?: Record<string, string[] | "fail"> }) {
  const asked: string[] = [];
  const dns: DnsLookup = {
    async txt(name) {
      asked.push(`TXT ${name}`);
      const answer = zone.txt?.[name];
      return answer === "fail" ? { ok: false } : { ok: true, values: answer ?? [] };
    },
    async cname(name) {
      asked.push(`CNAME ${name}`);
      const answer = zone.cname?.[name];
      return answer === "fail" ? { ok: false } : { ok: true, values: answer ?? [] };
    },
  };
  return { dns, asked };
}

const DOMAIN = "bat.example";
const KEY = "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC1";

/** What Resend asks for: SPF and a bounce MX on "send", a TXT DKIM key. */
const RESEND: ExpectedRecord[] = [
  { name: "send", type: "MX", value: "feedback-smtp.eu-west-1.amazonses.com" },
  { name: "send", type: "TXT", value: "v=spf1 include:amazonses.com ~all" },
  { name: "resend._domainkey", type: "TXT", value: `p=${KEY}` },
];

/** What Amazon SES asks for: three DKIM CNAMEs, no SPF of ours. */
const SES: ExpectedRecord[] = ["t1", "t2", "t3"].map((token) => ({
  name: `${token}._domainkey.${DOMAIN}`,
  type: "CNAME",
  value: `${token}.dkim.amazonses.com`,
}));

const healthyResend = {
  "send.bat.example": ["v=spf1 include:amazonses.com ~all"],
  "amazonses.com": ["v=spf1 ip4:199.255.192.0/22 ip4:199.127.232.0/22 -all"],
  "resend._domainkey.bat.example": [`p=${KEY}`],
  "_dmarc.bat.example": ["v=DMARC1; p=quarantine; rua=mailto:dmarc@bat.example"],
};

const codes = (findings: Array<{ code: string }>) => findings.map((finding) => finding.code);

describe("email authentication health", () => {
  it("passes a domain set up as the provider asks, with an enforcing DMARC", async () => {
    const { dns } = fakeDns({ txt: healthyResend });
    const report = await assessAuthentication({ domain: DOMAIN, sending: { provider: "resend", records: RESEND } }, dns);
    expect(report).toMatchObject({ spf: "GOOD", dkim: "GOOD", dmarc: "GOOD" });
    expect(codes(report.findings)).toEqual(["SPF_OK", "DKIM_OK", "DMARC_OK"]);
  });

  it("suggests a DMARC record when there is none, and says watch-only isn't enough", async () => {
    const missing = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "resend", records: RESEND } },
      fakeDns({ txt: { ...healthyResend, "_dmarc.bat.example": [] } }).dns,
    );
    expect(missing.dmarc).toBe("PROBLEM");
    expect(missing.findings).toContainEqual({
      check: "DMARC",
      code: "DMARC_MISSING",
      severity: "problem",
      name: "_dmarc.bat.example",
      value: SUGGESTED_DMARC,
    });
    const watching = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "resend", records: RESEND } },
      fakeDns({ txt: { ...healthyResend, "_dmarc.bat.example": ["v=DMARC1; p=none; pct=50"] } }).dns,
    );
    expect(watching.dmarc).toBe("ATTENTION");
    // pct only matters once there is a policy to apply.
    expect(codes(watching.findings)).toEqual(expect.arrayContaining(["DMARC_MONITOR_ONLY", "DMARC_NO_REPORTS"]));
    expect(codes(watching.findings)).not.toContain("DMARC_PARTIAL");
    const partial = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "resend", records: RESEND } },
      fakeDns({ txt: { ...healthyResend, "_dmarc.bat.example": ["v=DMARC1; p=reject; pct=25; rua=mailto:r@bat.example"] } }).dns,
    );
    expect(partial.findings).toContainEqual(expect.objectContaining({ code: "DMARC_PARTIAL", value: "25" }));
  });

  it("finds broken DMARC: two records, or no valid policy", async () => {
    const two = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "resend", records: RESEND } },
      fakeDns({ txt: { ...healthyResend, "_dmarc.bat.example": ["v=DMARC1; p=none", "v=DMARC1; p=reject"] } }).dns,
    );
    expect(codes(two.findings)).toContain("DMARC_MULTIPLE");
    const invalid = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "resend", records: RESEND } },
      fakeDns({ txt: { ...healthyResend, "_dmarc.bat.example": ["v=DMARC1; p=maybe"] } }).dns,
    );
    expect(invalid.dmarc).toBe("PROBLEM");
    expect(codes(invalid.findings)).toContain("DMARC_INVALID");
  });

  it("finds SPF records that are missing, doubled, lacking the provider, or open to anyone", async () => {
    const run = (spf: string[]) =>
      assessAuthentication(
        { domain: DOMAIN, sending: { provider: "resend", records: RESEND } },
        fakeDns({ txt: { ...healthyResend, "send.bat.example": spf } }).dns,
      );
    const missing = await run([]);
    expect(missing.spf).toBe("PROBLEM");
    expect(missing.findings).toContainEqual(
      expect.objectContaining({ code: "SPF_MISSING", name: "send.bat.example", value: "v=spf1 include:amazonses.com ~all" }),
    );
    expect(codes((await run(["v=spf1 include:amazonses.com ~all", "v=spf1 -all"])).findings)).toContain("SPF_MULTIPLE");
    const lacking = await run(["v=spf1 include:_spf.google.com ~all"]);
    expect(lacking.findings).toContainEqual(
      expect.objectContaining({ code: "SPF_PROVIDER_NOT_INCLUDED", value: "include:amazonses.com" }),
    );
    expect(codes((await run(["v=spf1 include:amazonses.com +all"])).findings)).toContain("SPF_ALLOWS_ANYONE");
    const open = await run(["v=spf1 include:amazonses.com"]);
    expect(open.spf).toBe("ATTENTION");
    expect(codes(open.findings)).toContain("SPF_NO_ALL");
    // Other TXT records at the name don't count as SPF.
    expect((await run(["google-site-verification=abc", "v=spf1 include:amazonses.com ~all"])).spf).toBe("GOOD");
  });

  it("counts SPF lookups through includes, and fails past ten", async () => {
    const includes = Array.from({ length: 6 }, (_, index) => `include:i${index}.example`).join(" ");
    const nested: Record<string, string[]> = {};
    for (let index = 0; index < 6; index += 1) nested[`i${index}.example`] = ["v=spf1 a mx -all"];
    const report = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "resend", records: RESEND } },
      fakeDns({
        txt: { ...healthyResend, ...nested, "send.bat.example": [`v=spf1 include:amazonses.com ${includes} ~all`] },
      }).dns,
    );
    expect(report.spf).toBe("PROBLEM");
    expect(codes(report.findings)).toContain("SPF_TOO_MANY_LOOKUPS");
  });

  it("checks DKIM keys and CNAMEs against the provider's", async () => {
    const different = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "resend", records: RESEND } },
      fakeDns({ txt: { ...healthyResend, "resend._domainkey.bat.example": ["v=DKIM1; k=rsa; p=OLDKEY"] } }).dns,
    );
    expect(different.dkim).toBe("PROBLEM");
    expect(different.findings).toContainEqual(
      expect.objectContaining({ code: "DKIM_DIFFERENT", name: "resend._domainkey.bat.example", value: `p=${KEY}` }),
    );
    // A key split across strings, or with spaces, is the same key.
    const split = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "resend", records: RESEND } },
      fakeDns({ txt: { ...healthyResend, "resend._domainkey.bat.example": [`v=DKIM1; k=rsa; p=${KEY.slice(0, 20)} ${KEY.slice(20)}`] } }).dns,
    );
    expect(split.dkim).toBe("GOOD");

    const cnames = Object.fromEntries(SES.map((record) => [record.name, [`${record.value}.`]]));
    const ses = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "ses", records: SES } },
      fakeDns({ txt: { "_dmarc.bat.example": ["v=DMARC1; p=reject; rua=mailto:r@bat.example"] }, cname: cnames }).dns,
    );
    // SES uses its own return address: SPF is fine, DMARC rests on DKIM.
    expect(ses).toMatchObject({ spf: "GOOD", dkim: "GOOD", dmarc: "GOOD" });
    expect(codes(ses.findings)).toContain("SPF_PROVIDER_RETURN_PATH");

    const sesMissing = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "ses", records: SES } },
      fakeDns({
        txt: { "_dmarc.bat.example": ["v=DMARC1; p=reject; rua=mailto:r@bat.example"] },
        cname: { ...cnames, "t2._domainkey.bat.example": [] },
      }).dns,
    );
    expect(sesMissing.dkim).toBe("PROBLEM");
    expect(sesMissing.findings).toContainEqual(
      expect.objectContaining({ code: "DKIM_MISSING", name: "t2._domainkey.bat.example", value: "t2.dkim.amazonses.com" }),
    );
    // With DKIM broken and SPF on Amazon's domain, nothing aligns.
    expect(sesMissing.dmarc).toBe("PROBLEM");
    expect(codes(sesMissing.findings)).toContain("DMARC_WOULD_FAIL");
  });

  it("lets SPF carry DMARC when DKIM is broken, unless DMARC asks for an exact match", async () => {
    const zone = { ...healthyResend, "resend._domainkey.bat.example": [] as string[] };
    const relaxed = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "resend", records: RESEND } },
      fakeDns({ txt: zone }).dns,
    );
    expect(codes(relaxed.findings)).not.toContain("DMARC_WOULD_FAIL");
    const strict = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "resend", records: RESEND } },
      fakeDns({ txt: { ...zone, "_dmarc.bat.example": ["v=DMARC1; p=reject; aspf=s; rua=mailto:r@bat.example"] } }).dns,
    );
    expect(codes(strict.findings)).toEqual(expect.arrayContaining(["DMARC_STRICT_SPF", "DMARC_WOULD_FAIL"]));
  });

  it("says a domain that doesn't send uses neither SPF nor DKIM, and suggests refusing fakes", async () => {
    const { dns, asked } = fakeDns({ txt: {} });
    const report = await assessAuthentication({ domain: DOMAIN, sending: null }, dns);
    expect(report).toMatchObject({ spf: "NOT_USED", dkim: "NOT_USED", dmarc: "ATTENTION" });
    expect(report.findings).toEqual([
      expect.objectContaining({ code: "DMARC_MISSING", severity: "attention", value: SUGGESTED_DMARC_NO_SENDING }),
    ]);
    expect(asked).toEqual(["TXT _dmarc.bat.example"]);
  });

  it("reports a lookup that got no answer as unknown, never as missing", async () => {
    const report = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "resend", records: RESEND } },
      fakeDns({ txt: { ...healthyResend, "send.bat.example": "fail", "_dmarc.bat.example": "fail" } }).dns,
    );
    expect(report.spf).toBe("UNKNOWN");
    expect(report.dmarc).toBe("UNKNOWN");
    expect(codes(report.findings)).not.toContain("SPF_MISSING");
    expect(codes(report.findings)).not.toContain("DMARC_WOULD_FAIL");
  });

  it("asks the provider for its DKIM records when it hasn't listed any", async () => {
    const report = await assessAuthentication(
      { domain: DOMAIN, sending: { provider: "resend", records: RESEND.filter((record) => !record.name.includes("_domainkey")) } },
      fakeDns({ txt: healthyResend }).dns,
    );
    expect(report.dkim).toBe("UNKNOWN");
    expect(codes(report.findings)).toContain("DKIM_NOT_LISTED");
  });

  it("reads provider record names relative to the domain", () => {
    expect(absoluteName("send", DOMAIN)).toBe("send.bat.example");
    expect(absoluteName("@", DOMAIN)).toBe("bat.example");
    expect(absoluteName("Send.Bat.Example.", DOMAIN)).toBe("send.bat.example");
    expect(absoluteName("resend._domainkey", DOMAIN)).toBe("resend._domainkey.bat.example");
  });
});
