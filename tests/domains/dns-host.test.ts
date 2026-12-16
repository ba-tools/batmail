import { beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({ nameservers: {} as Record<string, string[]> }));

vi.mock("node:dns/promises", () => ({
  Resolver: class {
    setServers() {}
    async resolveNs(zone: string) {
      const hosts = dns.nameservers[zone];
      if (!hosts) throw Object.assign(new Error("none"), { code: "ENODATA" });
      return hosts;
    }
  },
}));

import { findDnsHost } from "@/modules/domains/infrastructure/record-lookup";

describe("where a domain's DNS is", () => {
  beforeEach(() => {
    dns.nameservers = {};
  });

  it("is Cloudflare by the nameservers of the domain or of the one above it", async () => {
    dns.nameservers["example.com"] = ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"];
    await expect(findDnsHost("Example.com.")).resolves.toBe("cloudflare");
    await expect(findDnsHost("mail.example.com")).resolves.toBe("cloudflare");
  });

  it("is not Cloudflare for a subdomain handed to another host", async () => {
    dns.nameservers["example.com"] = ["ada.ns.cloudflare.com"];
    dns.nameservers["mail.example.com"] = ["ns1.example.net"];
    await expect(findDnsHost("mail.example.com")).resolves.toBeNull();
  });

  it("is unknown elsewhere, for a lookalike, and when nothing answers", async () => {
    dns.nameservers["example.org"] = ["ns1.example.net"];
    dns.nameservers["example.net"] = ["ns.cloudflare.com.example.org"];
    await expect(findDnsHost("example.org")).resolves.toBeNull();
    await expect(findDnsHost("example.net")).resolves.toBeNull();
    await expect(findDnsHost("example.com")).resolves.toBeNull();
  });
});
