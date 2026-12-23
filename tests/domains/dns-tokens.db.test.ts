/**
 * Saved Cloudflare DNS tokens: checked against the domain before they are
 * kept, encrypted, never shown, picked by what they cover, and enough to
 * write a domain's records and take them out again. Runs the real routes
 * against Resend and Cloudflare in memory.
 */
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

vi.mock("@/platform/session", async () => {
  const { testContext } = await import("../support/context");
  return { requireSession: async () => ({ ctx: testContext("browser") }) };
});

vi.mock("@/platform/config/web-environment", () => ({
  getWebEnvironment: () => ({ webhookBaseUrl: null, cloudflareDns: null }),
}));

import { prisma } from "@/platform/db/prisma";
import { GET as previewDns, POST as applyDns } from "@/app/api/domains/[id]/dns/cloudflare/route";
import { POST as addToken } from "@/app/api/domains/[id]/dns/cloudflare/token/route";
import { GET as listTokens } from "@/app/api/domains/dns-tokens/route";
import { DELETE as removeToken, PATCH as updateToken } from "@/app/api/domains/dns-tokens/[id]/route";
import { GET as listDomains, POST as addDomain } from "@/app/api/domains/route";
import { POST as addProvider } from "@/app/api/providers/route";
import { describeDomainLifecycle } from "@/modules/domains/infrastructure/domain-lifecycle";
import { testContext } from "../support/context";
import { fakeCloudflareDns } from "./support/fake-cloudflare-dns";

const secret = () => crypto.randomBytes(20).toString("hex");
const FIRST = secret();
const SECOND = secret();
const REPLACEMENT = secret();

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const first = fakeCloudflareDns("first.example", [{ type: "TXT", name: "first.example", content: "site-verification=1" }]);
const second = fakeCloudflareDns("second.example", []);
/** The zone each token Cloudflare knows reaches. */
const tokens = new Map([
  [FIRST, first],
  [SECOND, second],
]);
const resendDomains = new Map<string, string>();

async function providers(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const bearer = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
  if (url.hostname === "api.cloudflare.com") {
    const zone = tokens.get(bearer);
    if (!zone) return json({ success: false, errors: [{ code: 9109, message: "Invalid access token" }] }, 403);
    return zone.fetchImpl(input, init);
  }
  const method = init?.method ?? "GET";
  const body = (id: string) => ({
    object: "domain",
    id,
    name: resendDomains.get(id),
    status: "not_started",
    created_at: new Date().toISOString(),
    region: "us-east-1",
    capabilities: { sending: "enabled", receiving: "enabled" },
    records: [
      { record: "DKIM", name: "resend._domainkey", type: "TXT", ttl: "Auto", status: "not_started", value: "p=abc" },
      { record: "SPF", name: "send", type: "MX", ttl: "Auto", status: "not_started", value: "feedback.example.net", priority: 10 },
    ],
  });
  if (url.pathname === "/domains" && method === "GET") {
    return json({ object: "list", has_more: false, data: [...resendDomains.keys()].map(body) });
  }
  if (url.pathname === "/domains") {
    const id = crypto.randomUUID();
    resendDomains.set(id, (JSON.parse(String(init?.body)) as { name: string }).name);
    return json(body(id), 201);
  }
  const id = /^\/domains\/([^/]+)/.exec(url.pathname)?.[1];
  if (id && resendDomains.has(id)) return json(body(id));
  return json({ object: "list", has_more: false, data: [] });
}

describe("saved Cloudflare DNS tokens", () => {
  const seen: string[] = [];
  const domains: Record<string, string> = {};

  async function call(
    handler: (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>,
    method: string,
    id = "",
    body?: unknown,
  ) {
    const response = await handler(
      new NextRequest("http://localhost/api", { method, body: body === undefined ? undefined : JSON.stringify(body) }),
      { params: Promise.resolve({ id }) },
    );
    const text = await response.text();
    seen.push(text);
    return { status: response.status, body: (text ? JSON.parse(text) : null) as { code?: string; data: never } };
  }

  beforeAll(async () => {
    vi.stubGlobal("fetch", vi.fn(providers));
    for (const method of ["error", "warn", "log"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void seen.push(JSON.stringify(args)));
    }
    const connection = await call(addProvider, "POST", "", { provider: "resend", name: "Resend", secret: "re_example_key_for_tests" });
    const choice = { provider: "resend", connectionId: (connection.body.data as { id: string }).id };
    for (const name of ["first.example", "second.example"]) {
      const added = await call(addDomain, "POST", "", { domain: name, receiving: choice, sending: choice });
      domains[name] = (added.body.data as { id: string }).id;
    }
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await prisma.$disconnect();
  });

  it("asks for a token when there is none", async () => {
    expect(await call(previewDns, "GET", domains["first.example"])).toMatchObject({
      status: 409,
      body: { code: "DNS_PROVIDER_NOT_CONFIGURED" },
    });
  });

  it("keeps nothing of a token Cloudflare refuses or that doesn't cover the domain", async () => {
    const id = domains["first.example"];
    expect(await call(addToken, "POST", id, { name: "Wrong", token: secret() })).toMatchObject({
      body: { code: "DNS_PROVIDER_INVALID_CREDENTIAL" },
    });
    expect(await call(addToken, "POST", id, { name: "Other", token: SECOND })).toMatchObject({
      body: { code: "DNS_PROVIDER_ZONE_NOT_FOUND" },
    });
    expect(await prisma.dnsToken.count()).toBe(0);
    expect(await prisma.vaultItem.count({ where: { purpose: "DNS_HOST_CREDENTIAL" } })).toBe(0);
  });

  it("saves one that does, previews without writing, then adds only the missing records", async () => {
    const id = domains["first.example"];
    const saved = await call(addToken, "POST", id, { name: "Cloudflare DNS", token: ` ${FIRST} ` });
    expect(saved).toMatchObject({ status: 200, body: { data: { name: "Cloudflare DNS", keyHint: `…${FIRST.slice(-4)}` } } });

    const preview = await call(previewDns, "GET", id);
    expect((preview.body.data as { records: Array<{ action: string }> }).records.map((record) => record.action)).toEqual(["CREATE", "CREATE", "CREATE"]);
    expect(first.writes).toEqual([]);

    expect((await call(applyDns, "POST", id, { confirmed: true })).status).toBe(200);
    expect(first.writes.map((write) => `${write.method} ${write.name}`).sort()).toEqual([
      "POST _dmarc.first.example",
      "POST resend._domainkey.first.example",
      "POST send.first.example",
    ]);
    // The look at the records starts by itself.
    const domain = await prisma.domain.findUniqueOrThrow({ where: { id } });
    expect(domain.dnsCheckStartedAt).not.toBeNull();
    expect(domain.dnsCheckNextAt).not.toBeNull();
  });

  it("asks for another when the saved one doesn't cover the next domain, then uses each where it fits", async () => {
    const id = domains["second.example"];
    expect(await call(previewDns, "GET", id)).toMatchObject({ body: { code: "DNS_PROVIDER_ZONE_NOT_FOUND" } });
    expect(await call(addToken, "POST", id, { name: "Cloudflare DNS", token: SECOND })).toMatchObject({
      status: 409,
      body: { code: "DNS_TOKEN_NAME_TAKEN" },
    });
    expect(await prisma.vaultItem.count({ where: { purpose: "DNS_HOST_CREDENTIAL" } })).toBe(1);
    expect((await call(addToken, "POST", id, { name: "Second", token: SECOND })).status).toBe(200);
    for (const name of ["first.example", "second.example"]) {
      expect(await call(previewDns, "GET", domains[name])).toMatchObject({ status: 200, body: { data: { zoneName: name } } });
    }
  });

  it("offers Fix DNS and cleanup through the token for the domain it was used for", async () => {
    const listed = await call(listDomains, "GET");
    const automation = Object.fromEntries(
      (listed.body.data as Array<{ name: string; dnsAutomation: boolean }>).map((domain) => [domain.name, domain.dnsAutomation]),
    );
    expect(automation).toEqual({ "first.example": true, "second.example": false });
    const plan = await describeDomainLifecycle(testContext(), domains["first.example"]!);
    expect(plan.cleanup.filter((option) => option.kind === "dns_record")).toHaveLength(3);
  });

  it("renames, replaces and removes a token, deleting the secret each time", async () => {
    const list = async () => (await call(listTokens, "GET")).body.data as Array<{ id: string; name: string; keyHint: string }>;
    const token = (await list()).find((item) => item.name === "Cloudflare DNS")!;
    expect((await call(updateToken, "PATCH", token.id, { name: "Second" })).body).toMatchObject({ code: "DNS_TOKEN_NAME_TAKEN" });
    expect((await call(updateToken, "PATCH", token.id, { name: "Main" })).status).toBe(200);
    expect((await call(updateToken, "PATCH", token.id, { token: REPLACEMENT })).body).toMatchObject({
      code: "DNS_PROVIDER_INVALID_CREDENTIAL",
    });
    tokens.set(REPLACEMENT, first);
    expect((await call(updateToken, "PATCH", token.id, { token: REPLACEMENT })).body.data).toMatchObject({
      name: "Main",
      keyHint: `…${REPLACEMENT.slice(-4)}`,
    });
    tokens.delete(FIRST);
    expect((await call(previewDns, "GET", domains["first.example"])).status).toBe(200);
    expect(await prisma.vaultItem.count({ where: { purpose: "DNS_HOST_CREDENTIAL" } })).toBe(2);

    for (const item of await list()) expect((await call(removeToken, "DELETE", item.id)).status).toBe(200);
    expect((await call(removeToken, "DELETE", token.id)).body).toMatchObject({ code: "DNS_TOKEN_NOT_FOUND" });
    expect(await prisma.vaultItem.count({ where: { purpose: "DNS_HOST_CREDENTIAL" } })).toBe(0);
    // The records stay.
    expect(first.zone).toHaveLength(4);
  });

  it("puts no token in any response, log, audit row or column", async () => {
    const stored = JSON.stringify([await prisma.auditEvent.findMany(), await prisma.dnsToken.findMany(), await prisma.dnsRecordChange.findMany()]);
    for (const token of [FIRST, SECOND, REPLACEMENT]) {
      expect(seen.join("\n")).not.toContain(token);
      expect(stored).not.toContain(token);
    }
  });
});
