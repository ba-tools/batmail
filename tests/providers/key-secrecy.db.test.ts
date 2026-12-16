/**
 * Provider keys and signing secrets are written once, into the vault, and
 * never come back out: not in any API response, error, log line, audit row
 * or other database column. Runs the real routes and the real Resend
 * adapter against a fake Resend API that does the worst thing a provider
 * can: echo the caller's key in every error it returns.
 */
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
  getWebEnvironment: () => ({ webhookBaseUrl: "https://hooks.secrecy.example", cloudflareDns: null }),
}));

import { prisma } from "@/platform/db/prisma";
import { configureDomainWebhookControl } from "@/modules/domains/infrastructure/domain-control";
import { testContext } from "../support/context";
import { GET as listProviders, POST as addProvider } from "@/app/api/providers/route";
import { PATCH as changeProvider, DELETE as removeProvider } from "@/app/api/providers/[id]/route";
import { POST as rotateKey } from "@/app/api/providers/[id]/key/route";
import { DELETE as retireKey } from "@/app/api/providers/[id]/key/[credentialId]/route";
import { GET as listDomains, POST as addDomain } from "@/app/api/domains/route";

const FIRST_KEY = `re_first_${crypto.randomBytes(12).toString("hex")}`;
const SECOND_KEY = `re_second_${crypto.randomBytes(12).toString("hex")}`;
const WRONG_KEY = `re_wrong_${crypto.randomBytes(12).toString("hex")}`;
const WEBHOOK_SECRET = `whsec_${crypto.randomBytes(18).toString("base64")}`;
const SECRETS = [FIRST_KEY, SECOND_KEY, WRONG_KEY, WEBHOOK_SECRET, WEBHOOK_SECRET.replace(/^whsec_/, "")];

/** What the fake Resend API does next. */
const api = {
  // Keys Resend knows; anything else is refused, the key quoted back.
  known: new Set<string>(),
  failDomainCreate: false as false | "status" | "network",
  domains: new Map<string, { id: string; name: string }>(),
};

function bearer(init: RequestInit | undefined) {
  const headers = new Headers(init?.headers);
  return (headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function domainBody(domain: { id: string; name: string }) {
  return {
    object: "domain",
    id: domain.id,
    name: domain.name,
    status: "not_started",
    created_at: new Date().toISOString(),
    region: "us-east-1",
    capabilities: { sending: "enabled", receiving: "enabled" },
    records: [
      { record: "DKIM", name: "resend._domainkey", type: "TXT", ttl: "Auto", status: "not_started", value: "p=abc" },
    ],
  };
}

async function fakeResend(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? "GET").toUpperCase();
  const key = bearer(init);
  if (url.hostname !== "api.resend.com") throw new Error(`unexpected request to ${url.hostname}`);
  if (!api.known.has(key)) {
    // A provider quoting the key back in its message.
    return json({ statusCode: 401, name: "invalid_api_key", message: `API key ${key} is invalid` }, 401);
  }
  if (url.pathname === "/domains" && method === "GET") {
    return json({ object: "list", has_more: false, data: [...api.domains.values()].map(domainBody) });
  }
  if (url.pathname === "/domains" && method === "POST") {
    if (api.failDomainCreate === "network") throw new TypeError(`fetch failed while sending ${key}`);
    if (api.failDomainCreate === "status") {
      return json({ statusCode: 500, name: "application_error", message: `Internal error for ${key}` }, 500);
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
    const domain = { id: crypto.randomUUID(), name: body.name };
    api.domains.set(domain.id, domain);
    return json(domainBody(domain), 201);
  }
  const domainMatch = /^\/domains\/([^/]+)(\/verify)?$/.exec(url.pathname);
  if (domainMatch) {
    const domain = api.domains.get(domainMatch[1]!);
    if (!domain) return json({ statusCode: 404, name: "not_found", message: `Not found (${key})` }, 404);
    if (method === "DELETE") {
      api.domains.delete(domain.id);
      return json({ object: "domain", id: domain.id, deleted: true });
    }
    return json(domainBody(domain));
  }
  if (url.pathname === "/webhooks" && method === "GET") return json({ object: "list", has_more: false, data: [] });
  if (url.pathname === "/webhooks" && method === "POST") {
    return json({ object: "webhook", id: crypto.randomUUID(), signing_secret: WEBHOOK_SECRET }, 201);
  }
  if (url.pathname.startsWith("/webhooks/")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string; events?: string[] };
    return json({
      object: "webhook",
      id: url.pathname.split("/")[2],
      endpoint: body.endpoint ?? "https://hooks.secrecy.example",
      events: body.events ?? ["email.received"],
      status: "enabled",
      created_at: new Date().toISOString(),
    });
  }
  return json({ statusCode: 404, name: "not_found", message: `No route for ${key}` }, 404);
}

function request(url: string, method: string, body?: unknown) {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("provider keys never leave the vault", () => {
  const seen: string[] = [];
  const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });

  async function read(response: Response) {
    const text = await response.text();
    seen.push(`${response.status} ${text}`, JSON.stringify([...response.headers.entries()]));
    return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
  }

  beforeAll(() => {
    vi.stubGlobal("fetch", vi.fn(fakeResend));
    for (const method of ["error", "warn", "log", "info", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        seen.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg, Object.getOwnPropertyNames(arg ?? {})))).join(" "));
      });
    }
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      vi.spyOn(stream, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
        seen.push(String(chunk));
        return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write);
    }
  });

  beforeEach(() => {
    api.failDomainCreate = false;
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  let connectionId = "";
  let firstCredentialId = "";

  it("names a wrong key by category, never quoting what the provider said", async () => {
    const refused = await read(
      await addProvider(request("/api/providers", "POST", { provider: "resend", name: "My Resend", secret: WRONG_KEY })),
    );
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body).toMatchObject({ code: "PROVIDER_KEY_INVALID" });
    expect(await prisma.providerConnection.count()).toBe(0);
  });

  it("keeps a checked key only in the vault and lists only enough of it to recognise it by", async () => {
    api.known.add(FIRST_KEY);
    const added = await read(
      await addProvider(request("/api/providers", "POST", { provider: "resend", name: "My Resend", secret: FIRST_KEY })),
    );
    expect(added.status).toBe(201);
    connectionId = (added.body!.data as { id: string }).id;
    const listed = await read(await listProviders(request("/api/providers", "GET")));
    expect(listed.status).toBe(200);
    const [connection] = listed.body!.data as Array<{
      id: string;
      key: { saved: boolean; hint: string | null; versions: Array<{ id: string; status: string }> };
    }>;
    expect(connection!.id).toBe(connectionId);
    expect(connection!.key.saved).toBe(true);
    const hint = `${FIRST_KEY.slice(0, 7)}…${FIRST_KEY.slice(-4)}`;
    expect(connection!.key.hint).toBe(hint);
    // A key saved before hints were kept gets its own when listed.
    await prisma.$executeRaw`ALTER TABLE provider_connection_credentials DISABLE TRIGGER provider_connection_credentials_enforce_lifecycle`;
    await prisma.$executeRaw`UPDATE provider_connection_credentials SET key_hint = NULL`;
    await prisma.$executeRaw`ALTER TABLE provider_connection_credentials ENABLE TRIGGER provider_connection_credentials_enforce_lifecycle`;
    const again = await read(await listProviders(request("/api/providers", "GET")));
    expect((again.body!.data as Array<{ key: { hint: string | null } }>)[0]!.key.hint).toBe(hint);
    firstCredentialId = connection!.key.versions.find((version) => version.status === "ACTIVE")!.id;
    expect(await read(await changeProvider(request(`/api/providers/${connectionId}`, "PATCH", { name: "Resend main" }), params({ id: connectionId })))).toMatchObject({ status: 200 });
  });

  it("sets a domain up with the key, failing by category when the provider errs or can't be reached", async () => {
    api.failDomainCreate = "status";
    const failed = await read(
      await addDomain(
        request("/api/domains", "POST", {
          domain: "secrecy.example.com",
          receiving: { provider: "resend", connectionId },
          sending: { provider: "resend", connectionId },
        }),
      ),
    );
    expect(failed.status).toBeGreaterThanOrEqual(400);
    expect(String(failed.body!.code)).toMatch(/^DOMAIN_PROVIDER_/);

    api.failDomainCreate = "network";
    const unreachable = await read(
      await addDomain(
        request("/api/domains", "POST", {
          domain: "secrecy.example.com",
          receiving: { provider: "resend", connectionId },
          sending: { provider: "resend", connectionId },
        }),
      ),
    );
    expect(unreachable.status).toBeGreaterThanOrEqual(400);

    api.failDomainCreate = false;
    const added = await read(
      await addDomain(
        request("/api/domains", "POST", {
          domain: "secrecy.example.com",
          receiving: { provider: "resend", connectionId },
          sending: { provider: "resend", connectionId },
        }),
      ),
    );
    expect(added.status).toBe(201);
    // Setting it up makes no webhook; the owner can still ask for one.
    await configureDomainWebhookControl(testContext(), (added.body!.data as { id: string }).id, "https://hooks.example.net");
    const setup = await prisma.domainProviderSetup.findFirstOrThrow({ where: { connectionId } });
    // The webhook's signing secret went into the vault too.
    expect(setup.webhookSecretVaultItemId).toBeTruthy();
    expect((await read(await listDomains(request("/api/domains", "GET")))).status).toBe(200);
  });

  it("rotates in stages: a wrong key refused by category, the right one active, the old one kept until revoked", async () => {
    const refused = await read(
      await rotateKey(request(`/api/providers/${connectionId}/key`, "POST", { secret: WRONG_KEY }), params({ id: connectionId })),
    );
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body).toMatchObject({ code: "PROVIDER_KEY_INVALID" });

    api.known.add(SECOND_KEY);
    const rotated = await read(
      await rotateKey(request(`/api/providers/${connectionId}/key`, "POST", { secret: SECOND_KEY }), params({ id: connectionId })),
    );
    expect(rotated.status).toBe(200);
    const credentials = await prisma.providerConnectionCredential.findMany({ where: { connectionId }, orderBy: { createdAt: "asc" } });
    expect(credentials.map((credential) => credential.status)).toEqual(["RETIRING", "ACTIVE"]);
    const listed = await read(await listProviders(request("/api/providers", "GET")));
    expect(JSON.stringify(listed.body)).toContain(firstCredentialId);

    const retired = await read(
      await retireKey(
        request(`/api/providers/${connectionId}/key/${firstCredentialId}`, "DELETE", { confirmRevoked: true }),
        params({ id: connectionId, credentialId: firstCredentialId }),
      ),
    );
    expect(retired.status).toBe(200);
    const after = await prisma.providerConnectionCredential.findUniqueOrThrow({ where: { id: firstCredentialId } });
    expect(after.status).toBe("RETIRED");
    expect(after.vaultItemId).toBeNull();
  });

  it("refuses to remove a connection a domain uses, by code", async () => {
    const refused = await read(
      await removeProvider(request(`/api/providers/${connectionId}`, "DELETE", { confirmRevoked: true }), params({ id: connectionId })),
    );
    expect(refused.body).toMatchObject({ code: "CONNECTION_IN_USE" });
  });

  it("left no key or signing secret in any response, error, log line, audit row or database column", async () => {
    const audit = JSON.stringify(await prisma.auditEvent.findMany());
    expect(audit.length).toBeGreaterThan(2);
    const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
    `;
    const rows: string[] = [];
    for (const { tablename } of tables) {
      const [dump] = await prisma.$queryRawUnsafe<Array<{ rows: unknown }>>(
        `SELECT coalesce(json_agg(t)::text, '[]') AS rows FROM "${tablename}" t`,
      );
      rows.push(`${tablename}: ${String(dump!.rows)}`);
    }
    // Something was really written, and the vault holds sealed values.
    expect(rows.join("\n")).toContain("secrecy.example.com");
    // The active key and the webhook's signing secret; the retired key's copy is gone.
    expect(await prisma.vaultItem.count()).toBe(2);

    const everything = [...seen, audit, ...rows].join("\n").toLowerCase();
    expect(seen.length).toBeGreaterThan(5);
    for (const secret of SECRETS) {
      expect(everything).not.toContain(secret.toLowerCase());
    }
  });
});
