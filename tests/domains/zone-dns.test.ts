import { describe, expect, it, vi } from "vitest";
import { zoneDns, type Queries } from "@/modules/domains/infrastructure/system-dns";

// Right after "Update DNS", the check asks the zone's own nameservers,
// because the install's resolver can keep the old records for minutes.

function resolver(txt: Record<string, string[]>, cname: Record<string, string[]> = {}) {
  const missing = () => Object.assign(new Error("none"), { code: "ENODATA" });
  return {
    resolveTxt: vi.fn(async (name: string) => {
      if (!(name in txt)) throw missing();
      return txt[name]!.map((value) => [value]);
    }),
    resolveCname: vi.fn(async (name: string) => {
      if (!(name in cname)) throw missing();
      return cname[name]!;
    }),
  } satisfies Queries;
}

describe("DNS asked of the zone's own nameservers", () => {
  it("reads names inside the zone from its nameservers, not the stale resolver", async () => {
    const system = resolver({ "_dmarc.example.org": ["v=DMARC1; p=none"] });
    const zone = resolver({ "_dmarc.example.org": ["v=DMARC1; p=quarantine"] });
    const nameservers = vi.fn(async () => zone);
    const dns = zoneDns("example.org.", { system, nameservers });

    await expect(dns.txt("_dmarc.example.org")).resolves.toEqual({ ok: true, values: ["v=DMARC1; p=quarantine"] });
    await expect(dns.txt("Example.org")).resolves.toEqual({ ok: true, values: [] });
    expect(nameservers).toHaveBeenCalledTimes(1);
    expect(nameservers).toHaveBeenCalledWith("example.org");
    expect(system.resolveTxt).toHaveBeenCalledTimes(1);
  });

  it("asks the system resolver for names outside the zone", async () => {
    const system = resolver({ "amazonses.com": ["v=spf1 ip4:192.0.2.0/24 -all"] });
    const zone = resolver({});
    const dns = zoneDns("example.org", { system, nameservers: async () => zone });

    await expect(dns.txt("amazonses.com")).resolves.toEqual({ ok: true, values: ["v=spf1 ip4:192.0.2.0/24 -all"] });
    expect(zone.resolveTxt).not.toHaveBeenCalled();
  });

  it("falls back to the system resolver when the nameservers hold nothing or can't be found", async () => {
    const system = resolver({ "_dmarc.example.org": ["v=DMARC1; p=reject"] }, { "s1._domainkey.example.org": ["dkim.example.net"] });
    const handedOn = zoneDns("example.org", { system, nameservers: async () => resolver({}) });
    await expect(handedOn.txt("_dmarc.example.org")).resolves.toEqual({ ok: true, values: ["v=DMARC1; p=reject"] });

    const unknown = zoneDns("example.org", { system, nameservers: async () => null });
    await expect(unknown.cname("s1._domainkey.example.org")).resolves.toEqual({ ok: true, values: ["dkim.example.net"] });
  });

  it("says no answer, not nothing, when a lookup fails", async () => {
    const failing = {
      resolveTxt: async () => {
        throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" });
      },
      resolveCname: async () => [],
    };
    const dns = zoneDns("example.org", { system: failing, nameservers: async () => failing });
    await expect(dns.txt("_dmarc.example.org")).resolves.toEqual({ ok: false });
  });
});
