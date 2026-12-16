import { describe, expect, it } from "vitest";
import { judgeAnswers, judgeRecord, nextDnsCheck, recordNames } from "@/modules/domains/domain/dns-check";

const HOUR = 60 * 60 * 1000;
const found = (values: string[]) => ({ ok: true as const, values });
const silent = { ok: false as const };

describe("a record as DNS has it", () => {
  const dkim = { type: "TXT", name: "resend._domainkey", value: "p=MIGfKEY" };
  const spf = { type: "TXT", name: "send", value: "v=spf1 include:amazonses.com ~all" };
  const mx = { type: "MX", name: "@", value: "inbound.example.net" };

  it("is found however DNS writes it", () => {
    expect(judgeRecord(dkim, ["other text", '"v=DKIM1; k=rsa; p=MIGf" "KEY;"']).status).toBe("FOUND");
    expect(judgeRecord(mx, ["backup.example.org", "INBOUND.example.net."]).status).toBe("FOUND");
    expect(judgeRecord(spf, ["v=spf1 include:_spf.example.org include:amazonses.com -all"]).status).toBe("FOUND");
    expect(judgeRecord({ type: "TXT", name: "_check", value: "token-1" }, ["token-1"]).status).toBe("FOUND");
  });

  it("is wrong when another value stands in its place, and says which", () => {
    expect(judgeRecord(dkim, ["p=OTHER"])).toEqual({ status: "WRONG", value: "p=OTHER" });
    expect(judgeRecord(dkim, ["p=migfkey"]).status).toBe("WRONG");
    expect(judgeRecord(spf, ["v=spf1 include:_spf.example.org ~all"]).status).toBe("WRONG");
    expect(judgeRecord(mx, ["mail.example.org"])).toEqual({ status: "WRONG", value: "mail.example.org" });
    expect(judgeRecord(dkim, [`p=${"A".repeat(900)}`]).value).toHaveLength(500);
  });

  it("is missing when only unrelated text is there", () => {
    expect(judgeRecord(spf, ["site-verification=1"])).toEqual({ status: "MISSING", value: null });
    expect(judgeRecord(mx, [])).toEqual({ status: "MISSING", value: null });
    expect(judgeRecord({ type: "TXT", name: "_check", value: "token-1" }, ["token-2"]).status).toBe("MISSING");
  });

  it("counts as found from either resolver, else as the domain's nameservers say", () => {
    const right = found(["inbound.example.net"]);
    const other = found(["mail.example.org"]);
    expect(judgeAnswers(mx, [{ direct: right, system: found([]) }])?.status).toBe("FOUND");
    expect(judgeAnswers(mx, [{ direct: found([]), system: right }])?.status).toBe("FOUND");
    expect(judgeAnswers(mx, [{ direct: found([]), system: other }])?.status).toBe("MISSING");
    expect(judgeAnswers(mx, [{ direct: silent, system: other }])?.status).toBe("WRONG");
    expect(judgeAnswers(mx, [{ direct: silent, system: silent }])).toBeNull();
    expect(judgeAnswers(mx, [{ direct: found([]), system: found([]) }, { direct: right, system: silent }])?.status).toBe("FOUND");
  });
});

describe("a record's full name", () => {
  it("is read against the zone, and @ is the mail domain", () => {
    expect(recordNames("@", "mail.example.com", "example.com")).toEqual(["mail.example.com"]);
    expect(recordNames("send.mail", "mail.example.com", "example.com")).toEqual([
      "send.mail.example.com",
      "send.mail.mail.example.com",
    ]);
    expect(recordNames("send", "example.com", "example.com")).toEqual(["send.example.com"]);
    expect(recordNames("k1._domainkey.example.com", "example.com", "example.com")).toEqual(["k1._domainkey.example.com"]);
  });
});

describe("when the records are looked up again", () => {
  it("is every five minutes for an hour, then every hour, for three days", () => {
    const from = new Date("2026-08-10T12:00:00.000Z");
    const after = (ms: number) => {
      const now = new Date(from.getTime() + ms);
      const next = nextDnsCheck(from, now);
      return next && (next.getTime() - now.getTime()) / 60_000;
    };
    expect([0, HOUR - 1, HOUR, 71 * HOUR].map(after)).toEqual([5, 5, 60, 60]);
    expect(after(71 * HOUR + 1)).toBeNull();
    let looks = 1;
    for (let at = nextDnsCheck(from, from); at; at = nextDnsCheck(from, at)) looks += 1;
    expect(looks).toBe(84);
  });
});
