import { describe, expect, it, vi } from "vitest";
import { CloudflareDnsProvider } from "@/platform/email-providers/cloudflare/cloudflare-dns-provider";
import { DnsProviderError } from "@/platform/email-providers/dns-provider";
import type { ProviderDnsRecord } from "@/platform/email-providers/mail-provider";

const zoneId = "0123456789abcdef0123456789abcdef";
const accountId = "abcdef0123456789abcdef0123456789";
const recordId = "11111111111111111111111111111111";

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function zoneResponse() {
  return response({
    success: true,
    result: [
      {
        id: zoneId,
        name: "example.com",
        status: "active",
        account: { id: accountId },
      },
    ],
    result_info: { page: 1, total_pages: 1 },
  });
}

const desired: ProviderDnsRecord[] = [
  {
    record: "Receiving MX",
    name: "mail.example.com",
    type: "MX",
    value: "inbound-smtp.us-east-1.amazonaws.com",
    ttl: "Auto",
    priority: 10,
    status: "PENDING",
  },
  {
    record: "Sending DKIM",
    name: "resend._domainkey.mail.example.com",
    type: "TXT",
    value: "dkim-public-value",
    ttl: "Auto",
    priority: null,
    status: "PENDING",
  },
];

describe("Cloudflare DNS provider", () => {
  it("previews only the exact Resend records and selects the parent zone", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(zoneResponse())
      .mockResolvedValueOnce(response({ success: true, result: [] }))
      .mockResolvedValueOnce(
        response({
          success: true,
          result: [
            {
              id: recordId,
              type: "TXT",
              name: "resend._domainkey.mail.example.com",
              content: '"dkim-public-value"',
              ttl: 1,
              proxied: false,
            },
          ],
        }),
      );
    const provider = new CloudflareDnsProvider(
      "cloudflare-private-token",
      accountId,
      fetchMock,
    );

    await expect(provider.preview("mail.example.com", desired)).resolves.toEqual(
      {
        provider: "cloudflare",
        zoneName: "example.com",
        records: [
          expect.objectContaining({
            action: "CREATE",
            type: "MX",
            name: "mail.example.com",
          }),
          expect.objectContaining({
            action: "UNCHANGED",
            type: "TXT",
            name: "resend._domainkey.mail.example.com",
          }),
        ],
      },
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0]?.[0]).toContain(`account.id=${accountId}`);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(
      "unrelated.example.com",
    );
  });

  it("creates a missing record and updates only a matching MX priority", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(zoneResponse())
      .mockResolvedValueOnce(
        response({
          success: true,
          result: [
            {
              id: recordId,
              type: "MX",
              name: "mail.example.com",
              content: "inbound-smtp.us-east-1.amazonaws.com",
              ttl: 1,
              proxied: false,
              priority: 20,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(response({ success: true, result: [] }))
      .mockResolvedValueOnce(
        response({
          success: true,
          result: {
            id: recordId,
            type: "MX",
            name: "mail.example.com",
            content: "inbound-smtp.us-east-1.amazonaws.com",
            ttl: 1,
            proxied: false,
            priority: 10,
          },
        }),
      )
      .mockResolvedValueOnce(
        response({
          success: true,
          result: {
            id: "22222222222222222222222222222222",
            type: "TXT",
            name: "resend._domainkey.mail.example.com",
            content: "dkim-public-value",
            ttl: 1,
            proxied: false,
          },
        }),
      );
    const provider = new CloudflareDnsProvider(
      "cloudflare-private-token",
      accountId,
      fetchMock,
    );

    const result = await provider.reconcile("mail.example.com", desired);

    expect(result.records.map((record) => record.action)).toEqual([
      "UPDATE",
      "CREATE",
    ]);
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe("PATCH");
    expect(fetchMock.mock.calls[4]?.[1]?.method).toBe("POST");
    // Only what changes: the owner's TTL, proxy and comment stay.
    expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toEqual({
      content: expect.any(String),
      priority: 10,
    });
    expect(
      fetchMock.mock.calls.some((call) => call[1]?.method === "DELETE"),
    ).toBe(false);
  });

  it("fails before mutation when a CNAME occupies the required name", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(zoneResponse())
      .mockResolvedValueOnce(
        response({
          success: true,
          result: [
            {
              id: recordId,
              type: "CNAME",
              name: "mail.example.com",
              content: "elsewhere.example",
              ttl: 1,
              proxied: false,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(response({ success: true, result: [] }));
    const provider = new CloudflareDnsProvider(
      "private-token",
      accountId,
      fetchMock,
    );

    await expect(
      provider.reconcile("mail.example.com", desired),
    ).rejects.toEqual(
      expect.objectContaining<Partial<DnsProviderError>>({
        code: "CONFLICT",
        retryable: false,
      }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("adds MX and TXT at a zone apex whose CNAME Cloudflare flattens", async () => {
    // example.com's apex is a CNAME to a hosted site; receiving there must
    // still be possible. A CNAME below the apex still blocks (test above).
    const apexCname = {
      id: recordId,
      type: "CNAME",
      name: "example.com",
      content: "site.vercel-dns.example",
      ttl: 1,
      proxied: false,
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(zoneResponse())
      .mockResolvedValueOnce(response({ success: true, result: [apexCname] }))
      .mockResolvedValueOnce(response({ success: true, result: [apexCname] }));
    const provider = new CloudflareDnsProvider(
      "cloudflare-private-token",
      accountId,
      fetchMock,
    );

    const plan = await provider.preview("example.com", [
      { ...desired[0], name: "@" },
      { ...desired[1], record: "Verification", name: "@" },
    ]);

    expect(plan.records.map((record) => [record.type, record.action])).toEqual([
      ["MX", "CREATE"],
      ["TXT", "CREATE"],
    ]);
  });

  it("creates a provider's CNAME unproxied and never replaces another", async () => {
    const cname: ProviderDnsRecord = {
      record: "Sending",
      name: "rsend",
      type: "CNAME",
      value: "send.forge.rmta.net",
      ttl: "Auto",
      priority: null,
      status: "PENDING",
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(zoneResponse())
      .mockResolvedValueOnce(response({ success: true, result: [] }))
      .mockResolvedValueOnce(
        response({
          success: true,
          result: {
            id: recordId,
            type: "CNAME",
            name: "rsend.example.com",
            content: "send.forge.rmta.net",
            ttl: 1,
            proxied: false,
          },
        }),
      );
    const provider = new CloudflareDnsProvider("private-token", accountId, fetchMock);

    const created = await provider.reconcile("example.com", [cname]);
    expect(created.records).toEqual([
      expect.objectContaining({ action: "CREATE", type: "CNAME", name: "rsend.example.com" }),
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toMatchObject({
      type: "CNAME",
      name: "rsend.example.com",
      content: "send.forge.rmta.net",
      proxied: false,
    });

    for (const existing of [
      { type: "CNAME", content: "elsewhere.example" },
      { type: "A", content: "192.0.2.1" },
    ]) {
      const blockedFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(zoneResponse())
        .mockResolvedValueOnce(
          response({
            success: true,
            result: [{ id: recordId, name: "rsend.example.com", ttl: 1, proxied: false, ...existing }],
          }),
        );
      const blocked = new CloudflareDnsProvider("private-token", accountId, blockedFetch);
      await expect(blocked.reconcile("example.com", [cname])).rejects.toEqual(
        expect.objectContaining({ code: "CONFLICT" }),
      );
      expect(blockedFetch).toHaveBeenCalledTimes(2);
    }
  });

  it("shows a proxied CNAME with the right target as a conflict and never writes it", async () => {
    const cname: ProviderDnsRecord = {
      record: "Sending",
      name: "rsend",
      type: "CNAME",
      value: "send.forge.rmta.net",
      ttl: "Auto",
      priority: null,
      status: "PENDING",
    };
    const existing = (proxied: boolean) =>
      response({
        success: true,
        result: [{ id: recordId, type: "CNAME", name: "rsend.example.com", content: "send.forge.rmta.net", ttl: 1, proxied }],
      });

    // DNS only already: nothing to do, in the preview and when applied.
    const quiet = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(zoneResponse())
      .mockResolvedValueOnce(existing(false))
      .mockResolvedValueOnce(zoneResponse())
      .mockResolvedValueOnce(existing(false));
    const unchanged = new CloudflareDnsProvider("private-token", accountId, quiet);
    expect((await unchanged.preview("example.com", [cname])).records[0]?.action).toBe("UNCHANGED");
    expect((await unchanged.reconcile("example.com", [cname])).records[0]?.action).toBe("UNCHANGED");
    expect(quiet).toHaveBeenCalledTimes(4);

    // Proxied: a conflict in the preview, and applying writes nothing.
    const proxiedFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(zoneResponse())
      .mockResolvedValueOnce(existing(true))
      .mockResolvedValueOnce(zoneResponse())
      .mockResolvedValueOnce(existing(true));
    const proxied = new CloudflareDnsProvider("private-token", accountId, proxiedFetch);
    expect((await proxied.preview("example.com", [cname])).records[0]?.action).toBe("CONFLICT");
    await expect(proxied.reconcile("example.com", [cname])).rejects.toMatchObject({ code: "CONFLICT" });
    expect(proxiedFetch).toHaveBeenCalledTimes(4);

    // A preview taken while it was DNS only, then proxy turned on before
    // applying: the apply re-reads, refuses, and writes nothing.
    const stale = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(zoneResponse())
      .mockResolvedValueOnce(existing(false))
      .mockResolvedValueOnce(zoneResponse())
      .mockResolvedValueOnce(existing(true));
    const later = new CloudflareDnsProvider("private-token", accountId, stale);
    expect((await later.preview("example.com", [cname])).records[0]?.action).toBe("UNCHANGED");
    await expect(later.reconcile("example.com", [cname])).rejects.toMatchObject({ code: "CONFLICT" });
    expect(stale.mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
  });

  it("maps Cloudflare authorization failures without exposing response detail", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      response(
        {
          success: false,
          errors: [{ message: "private provider diagnostic" }],
        },
        403,
      ),
    );
    const provider = new CloudflareDnsProvider(
      "private-token",
      accountId,
      fetchMock,
    );

    const error = await provider
      .preview("mail.example.com", desired)
      .catch((caught: unknown) => caught);
    expect(error).toEqual(
      expect.objectContaining<Partial<DnsProviderError>>({
        code: "INSUFFICIENT_PERMISSION",
        retryable: false,
      }),
    );
    expect(String(error)).not.toContain("private provider diagnostic");
  });

  describe("with a token that names no account", () => {
    const provider = (fetchMock: typeof fetch) => new CloudflareDnsProvider("cloudflare-private-token", null, fetchMock);
    const none = () => response({ success: true, result: [] });

    it("finds the zone by name, the closest one first, then reads the domain's records", async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(none())
        .mockResolvedValueOnce(zoneResponse())
        .mockResolvedValueOnce(none());
      await provider(fetchMock).checkAccess("mail.example.com");
      const asked = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
      expect(asked.map((url) => url.searchParams.get("name"))).toEqual(["mail.example.com", "example.com", "mail.example.com"]);
      expect(asked[2]!.pathname).toContain(`/zones/${zoneId}/dns_records`);
    });

    it("says when no zone of the token holds the domain", async () => {
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => none());
      await expect(provider(fetchMock).checkAccess("mail.example.com")).rejects.toMatchObject({ code: "ZONE_NOT_FOUND" });
    });

    it("says when the token can find the zone but not its DNS records", async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(zoneResponse())
        .mockResolvedValueOnce(response({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403));
      await expect(provider(fetchMock).checkAccess("example.com")).rejects.toMatchObject({ code: "INSUFFICIENT_PERMISSION" });
    });

    it.each([
      [400, { code: 6003, message: "Invalid request headers" }],
      [403, { code: 9109, message: "Invalid access token" }],
    ])("knows a wrong token from one without access (%i)", async (status, error) => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(response({ success: false, errors: [error] }, status));
      await expect(provider(fetchMock).checkToken()).rejects.toMatchObject({ code: "INVALID_CREDENTIAL" });
    });
  });
});
