import { describe, expect, it } from "vitest";
import {
  CloudflareDomainSetup,
  CloudflareSending,
  cloudflareWebhookCodec,
  createCloudflareAdapter,
  signRelayNotice,
} from "@/platform/email-providers/cloudflare/cloudflare-adapter";
import { CloudflareApi } from "@/platform/email-providers/cloudflare/cloudflare-api";
import {
  DROP_BOX_BUCKET,
  isRelayKey,
  relayDomainKey,
  relayScriptName,
  RELAY_WORKER_SOURCE,
} from "@/platform/email-providers/cloudflare/relay-worker";
import { ProviderSendError } from "@/platform/email-providers/capabilities";
import { MailProviderError } from "@/platform/email-providers/mail-provider";

const accountId = "a".repeat(32);
const zoneId = "b".repeat(32);
const credential = { accountId, apiToken: "cf-token-value-0123456789", tokenId: "c".repeat(32) };

type Call = { method: string; path: string; body: unknown };

/** Cloudflare's API answered from a table of `METHOD path` → response. */
function fakeApi(routes: Record<string, (body: unknown) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = `${url.pathname.replace("/client/v4", "")}${url.search}`;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body ?? null;
    calls.push({ method, path, body });
    const route = routes[`${method} ${path}`] ?? routes[`${method} ${url.pathname.replace("/client/v4", "")}`];
    if (!route) return json({ success: false, errors: [{ code: 7003 }] }, 404);
    return route(body);
  }) as typeof fetch;
  return { api: new CloudflareApi(credential, fetchImpl), calls };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const ok = (result: unknown = {}) => () => json({ success: true, errors: [], result });

const message = {
  from: "me@example.com",
  to: ["ada@example.net"],
  cc: [],
  bcc: [],
  replyTo: [],
  subject: "Hello",
  text: "Hi",
  html: null,
  headers: {},
  attachments: [],
};

describe("the relay's signed notices", () => {
  const secret = "relay-secret-0123456789";
  const key = `domains/${relayDomainKey("example.com")}/0000000000001-${"d".repeat(8)}-${"e".repeat(4)}-${"f".repeat(4)}-${"0".repeat(4)}-${"1".repeat(12)}.eml`;
  const body = JSON.stringify({ key, to: "me@example.com", size: 10, receivedAt: new Date().toISOString() });
  function request(payload: string, timestamp: number, signature: string) {
    const headers: Record<string, string> = {
      "x-bat-relay-timestamp": String(timestamp),
      "x-bat-relay-signature": signature,
    };
    return { header: (name: string) => headers[name] ?? null, body: Buffer.from(payload) };
  }
  const now = Math.floor(Date.now() / 1000);

  it("accepts a fresh, correctly signed notice and reads it as a received email", () => {
    const verified = cloudflareWebhookCodec.verify(request(body, now, signRelayNotice(secret, body, now)), secret);
    expect(cloudflareWebhookCodec.parseNotification(verified)).toMatchObject({
      providerMessageId: key,
      recipients: ["me@example.com"],
    });
    expect(cloudflareWebhookCodec.parseDeliveryEvent(verified)).toBeNull();
  });

  it("refuses a changed body, a wrong secret, an old timestamp and a key the relay doesn't write", () => {
    const tampered = body.replace("me@", "you@");
    expect(() => cloudflareWebhookCodec.verify(request(tampered, now, signRelayNotice(secret, body, now)), secret)).toThrow();
    expect(() => cloudflareWebhookCodec.verify(request(body, now, signRelayNotice("other-secret", body, now)), secret)).toThrow();
    const old = now - 10 * 60;
    expect(() => cloudflareWebhookCodec.verify(request(body, old, signRelayNotice(secret, body, old)), secret)).toThrow();
    const foreign = JSON.stringify({ key: "other/raw.eml", to: "me@example.com", size: 1, receivedAt: new Date().toISOString() });
    expect(() =>
      cloudflareWebhookCodec.verify(request(foreign, now, signRelayNotice(secret, foreign, now)), secret),
    ).toThrow("INVALID_PAYLOAD");
  });

  it("names relay scripts and drop-box keys without the domain name", () => {
    expect(relayScriptName("a-very-long-subdomain.of-an-even-longer-domain-name.example.com").length).toBeLessThanOrEqual(63);
    expect(relayScriptName("example.com")).not.toContain("example");
    expect(isRelayKey(key, "example.com")).toBe(true);
    expect(isRelayKey(key, "other.example")).toBe(false);
    expect(isRelayKey("../secret")).toBe(false);
    // The relay writes before it notifies, and never waits on batmail.
    const handler = RELAY_WORKER_SOURCE.slice(RELAY_WORKER_SOURCE.indexOf("async email("));
    expect(handler.indexOf("DROP_BOX.put")).toBeGreaterThan(0);
    expect(handler.indexOf("DROP_BOX.put")).toBeLessThan(handler.indexOf("notify(env"));
    expect(RELAY_WORKER_SOURCE).toContain("ctx.waitUntil(");
  });
});

describe("strict Cloudflare sending", () => {
  function sending(response: () => Response | Promise<Response>) {
    return new CloudflareSending(fakeApi({ [`POST /accounts/${accountId}/email/sending/send`]: response }).api);
  }
  async function failure(response: () => Response | Promise<Response>) {
    return (await sending(response).send(message).catch((error: unknown) => error)) as ProviderSendError;
  }

  it("retries only after a definite refusal, never after one that may have sent", async () => {
    const throttled = await failure(() => json({ success: false, errors: [{ code: 10004 }] }, 429));
    expect(throttled).toMatchObject({ category: "RATE_LIMITED", notSent: true });
    const invalid = await failure(() => json({ success: false, errors: [{ code: 10001 }] }, 400));
    expect(invalid).toMatchObject({ category: "PERMANENT", notSent: true, code: "CLOUDFLARE_SEND_REFUSED_10001" });
    const forbidden = await failure(() => json({ success: false, errors: [{ code: 10102 }] }, 403));
    expect(forbidden).toMatchObject({ category: "PERMANENT", notSent: true });
    const serverError = await failure(() => json({ success: false, errors: [{ code: 10002 }] }, 500));
    expect(serverError).toMatchObject({ category: "AMBIGUOUS", notSent: false });
    const noAnswer = await failure(() => {
      throw new TypeError("fetch failed");
    });
    expect(noAnswer).toMatchObject({ category: "AMBIGUOUS" });
  });

  it("reads the outcome from the answer, as there are no delivery events", async () => {
    const answer = (result: Record<string, unknown>) => () =>
      json({ success: true, errors: [], result: { message_id: "cf-1", ...result } });
    expect(await sending(answer({ delivered: ["ada@example.net"] })).send(message)).toEqual({
      providerMessageId: "cf-1",
      status: "DELIVERED",
    });
    expect(await sending(answer({ permanent_bounces: ["ada@example.net"] })).send(message)).toMatchObject({
      status: "BOUNCED",
    });
    expect(await sending(answer({ queued: ["ada@example.net"] })).send(message)).toEqual({ providerMessageId: "cf-1" });
    expect(await new CloudflareSending(fakeApi({}).api).lookUp()).toBeNull();
  });

  it("refuses more than 50 recipients before calling Cloudflare", async () => {
    const { api, calls } = fakeApi({});
    const error = await new CloudflareSending(api)
      .send({ ...message, to: Array.from({ length: 51 }, (_, index) => `r${index}@example.net`) })
      .catch((failure: unknown) => failure);
    expect(error).toMatchObject({ category: "PERMANENT", notSent: true });
    expect(calls).toHaveLength(0);
  });
});

describe("setting a domain up on its Cloudflare zone", () => {
  const domain = "mail.example.com";
  const script = relayScriptName(domain);
  function routes(overrides: Record<string, (body: unknown) => Response> = {}) {
    let routingOn = false;
    let catchAll: unknown = null;
    return {
      [`GET /zones?name=mail.example.com&account.id=${accountId}`]: ok([]),
      [`GET /zones?name=example.com&account.id=${accountId}`]: ok([{ id: zoneId, name: "example.com", status: "active" }]),
      [`GET /zones/${zoneId}`]: ok({ id: zoneId, name: "example.com", status: "active" }),
      [`GET /zones/${zoneId}/email/routing/rules/catch_all`]: () =>
        catchAll ? json({ success: true, errors: [], result: catchAll }) : json({ success: false, errors: [] }, 404),
      [`PUT /zones/${zoneId}/email/routing/rules/catch_all`]: (body: unknown) => {
        catchAll = body;
        return json({ success: true, errors: [], result: body });
      },
      [`GET /accounts/${accountId}/r2/buckets/${DROP_BOX_BUCKET}`]: () => json({ success: false, errors: [] }, 404),
      [`POST /accounts/${accountId}/r2/buckets`]: ok({ name: DROP_BOX_BUCKET }),
      [`PUT /accounts/${accountId}/r2/buckets/${DROP_BOX_BUCKET}/lifecycle`]: ok({}),
      [`GET /accounts/${accountId}/workers/scripts/${script}/settings`]: () => json({ success: false, errors: [] }, 404),
      [`PUT /accounts/${accountId}/workers/scripts/${script}`]: ok({}),
      // As a real zone answers when only a subdomain receives: the
      // zone's status and plain record list are the apex's; the subdomain's
      // come with ?subdomain=, as { errors, records }.
      [`GET /zones/${zoneId}/email/routing`]: () => json({ success: true, errors: [], result: { enabled: routingOn, status: routingOn ? "misconfigured" : "unconfigured" } }),
      [`POST /zones/${zoneId}/email/routing/dns`]: () => {
        routingOn = true;
        return json({ success: true, errors: [], result: { enabled: true } });
      },
      [`GET /zones/${zoneId}/email/routing/dns`]: ok([{ type: "MX", name: "example.com", content: "route1.mx.cloudflare.net", priority: 10 }]),
      [`GET /zones/${zoneId}/email/routing/dns?subdomain=${domain}`]: ok({
        errors: null,
        records: [{ type: "MX", name: domain, content: "route1.mx.cloudflare.net", priority: 10 }],
      }),
      [`GET /zones/${zoneId}/email/sending/subdomains`]: ok([]),
      [`GET /zones/${zoneId}/dns_records?per_page=500&page=1`]: () =>
        json({ success: true, errors: [], result: [{ type: "MX", name: domain, content: "route1.mx.cloudflare.net", priority: 10 }], result_info: { total_pages: 1 } }),
      ...overrides,
    };
  }

  it("sets up receiving: drop box with expiry, relay, Email Routing, and a catch-all to the relay", async () => {
    const { api, calls } = fakeApi(routes());
    const snapshot = await new CloudflareDomainSetup(api).createDomain(domain, {
      receivingEnabled: true,
      sendingEnabled: false,
    });
    const order = calls.filter((call) => call.method !== "GET").map((call) => `${call.method} ${call.path}`);
    expect(order).toEqual([
      `POST /accounts/${accountId}/r2/buckets`,
      `PUT /accounts/${accountId}/r2/buckets/${DROP_BOX_BUCKET}/lifecycle`,
      `PUT /accounts/${accountId}/workers/scripts/${script}`,
      `POST /zones/${zoneId}/email/routing/dns`,
      `PUT /zones/${zoneId}/email/routing/rules/catch_all`,
    ]);
    const lifecycle = calls.find((call) => call.path.endsWith("/lifecycle"))!.body as {
      rules: Array<{ deleteObjectsTransition: { condition: { maxAge: number } } }>;
    };
    expect(lifecycle.rules[0].deleteObjectsTransition.condition.maxAge).toBe(14 * 24 * 60 * 60);
    const catchAll = calls.find((call) => call.method === "PUT" && call.path.endsWith("catch_all"))!.body;
    expect(catchAll).toMatchObject({ enabled: true, actions: [{ type: "worker", value: [script] }] });
    expect(snapshot).toMatchObject({
      id: `${zoneId}:${domain}`,
      receivingEnabled: true,
      sendingEnabled: false,
      verificationStatus: "VERIFIED",
      state: { zoneName: "example.com", canSend: true },
    });
    expect(snapshot.records).toEqual([
      expect.objectContaining({ type: "MX", status: "VERIFIED" }),
    ]);
  });

  it("never takes over a catch-all someone else set up", async () => {
    const { api, calls } = fakeApi(
      routes({
        [`GET /zones/${zoneId}/email/routing/rules/catch_all`]: ok({
          enabled: true,
          actions: [{ type: "forward", value: ["me@personal.example"] }],
        }),
      }),
    );
    const error = await new CloudflareDomainSetup(api)
      .createDomain(domain, { receivingEnabled: true, sendingEnabled: false })
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(MailProviderError);
    expect((error as MailProviderError).code).toBe("CLOUDFLARE_CATCH_ALL_IN_USE");
    expect(calls.filter((call) => call.method !== "GET")).toHaveLength(0);
  });

  it("refuses a domain whose zone isn't on the account", async () => {
    const { api } = fakeApi(routes({ [`GET /zones?name=example.com&account.id=${accountId}`]: ok([]) }));
    await expect(
      new CloudflareDomainSetup(api).createDomain(domain, { receivingEnabled: true, sendingEnabled: false }),
    ).rejects.toMatchObject({ code: "CLOUDFLARE_ZONE_NOT_FOUND" });
  });

  it("never deletes the receiving relay when undoing a webhook step", async () => {
    const { api, calls } = fakeApi(routes());
    await new CloudflareDomainSetup(api).removeWebhook();
    expect(calls).toHaveLength(0);
  });

  it.each([403, 429, 500])(
    "fails the check instead of reporting no records needed when a DNS read answers %i",
    async (status) => {
      const failing = routes({
        [`GET /zones/${zoneId}/email/routing/dns?subdomain=${domain}`]: () => json({ success: false, errors: [{ code: 1 }] }, status),
      });
      const { api } = fakeApi(failing);
      const setup = new CloudflareDomainSetup(api);
      await setup.createDomain(domain, { receivingEnabled: true, sendingEnabled: false }).catch(() => null);
      await expect(setup.getDomain(`${zoneId}:${domain}`)).rejects.toBeInstanceOf(MailProviderError);
    },
  );

  it("reports a domain with no required records as not verified", async () => {
    const { api } = fakeApi(routes({ [`GET /zones/${zoneId}/email/routing/dns?subdomain=${domain}`]: ok({ errors: null, records: [] }) }));
    const setup = new CloudflareDomainSetup(api);
    const snapshot = await setup.createDomain(domain, { receivingEnabled: true, sendingEnabled: false });
    expect(snapshot.verificationStatus).not.toBe("VERIFIED");
  });

  it("gives the relay a fresh signing secret and its notice target when the webhook is set up", async () => {
    const { api, calls } = fakeApi(routes());
    const webhook = await new CloudflareDomainSetup(api).configureWebhook({
      providerDomainId: `${zoneId}:${domain}`,
      endpoint: "https://hooks.example.com/api/webhooks/cloudflare/domain-id",
    });
    expect(webhook).toMatchObject({ id: script, status: "ENABLED", events: ["email.received"] });
    expect(webhook.signingSecret?.length).toBeGreaterThan(30);
    const upload = calls.find((call) => call.method === "PUT" && call.path.endsWith(script))!.body as FormData;
    const metadata = JSON.parse(await (upload.get("metadata") as Blob).text());
    expect(metadata.bindings).toEqual(
      expect.arrayContaining([
        { type: "r2_bucket", name: "DROP_BOX", bucket_name: DROP_BOX_BUCKET },
        { type: "plain_text", name: "NOTIFY_URL", text: "https://hooks.example.com/api/webhooks/cloudflare/domain-id" },
        { type: "secret_text", name: "SIGNING_SECRET", text: webhook.signingSecret },
      ]),
    );
  });
});

describe("checking a Cloudflare key", () => {
  function adapterWith(routes: Record<string, () => Response>) {
    const original = globalThis.fetch;
    const { calls } = { calls: [] as string[] };
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const path = `${url.pathname.replace("/client/v4", "")}${url.search}`;
      calls.push(path);
      const route = routes[path];
      return route ? route() : json({ success: false, errors: [] }, 403);
    }) as typeof fetch;
    const adapter = createCloudflareAdapter(JSON.stringify({ accountId, apiToken: credential.apiToken }));
    return { adapter, restore: () => (globalThis.fetch = original) };
  }

  it("reads what the token can do and stores the token's id with it", async () => {
    const { adapter, restore } = adapterWith({
      [`/accounts/${accountId}/tokens/verify`]: ok({ id: "c".repeat(32), status: "active" }),
      [`/zones?account.id=${accountId}&per_page=50`]: ok([{ id: zoneId, name: "example.com", status: "active" }]),
      [`/accounts/${accountId}/workers/scripts`]: ok([]),
      [`/accounts/${accountId}/r2/buckets?per_page=1`]: ok({ buckets: [] }),
      [`/zones/${zoneId}/email/routing`]: ok({ enabled: false }),
      [`/zones/${zoneId}/email/sending/subdomains`]: ok([]),
    });
    try {
      expect(await adapter.checkCredential()).toEqual(["receiving", "sending", "domain_setup"]);
      expect(JSON.parse(await adapter.storedSecret!())).toEqual({
        accountId,
        apiToken: credential.apiToken,
        tokenId: "c".repeat(32),
      });
      expect(adapter.receiving).toBeDefined();
    } finally {
      restore();
    }
  });

  it("finds Email Routing on a zone the token covers when the first listed zone refuses", async () => {
    // Seen on a real account: the zone listing includes zones a token
    // limited to one zone can't use.
    const other = "d".repeat(32);
    const { adapter, restore } = adapterWith({
      [`/accounts/${accountId}/tokens/verify`]: ok({ id: "c".repeat(32), status: "active" }),
      [`/zones?account.id=${accountId}&per_page=50`]: ok([
        { id: other, name: "other.example", status: "active" },
        { id: zoneId, name: "example.com", status: "active" },
      ]),
      [`/accounts/${accountId}/workers/scripts`]: ok([]),
      [`/accounts/${accountId}/r2/buckets?per_page=1`]: ok({ buckets: [] }),
      [`/zones/${zoneId}/email/routing`]: ok({ enabled: false }),
    });
    try {
      expect(await adapter.checkCredential()).toEqual(["receiving", "domain_setup"]);
    } finally {
      restore();
    }
  });

  it("says plainly when the token can't list zones, or isn't active", async () => {
    const denied = adapterWith({
      [`/accounts/${accountId}/tokens/verify`]: ok({ id: "c".repeat(32), status: "active" }),
    });
    try {
      await expect(denied.adapter.checkCredential()).rejects.toMatchObject({ reason: "INSUFFICIENT_PERMISSION" });
    } finally {
      denied.restore();
    }
    const inactive = adapterWith({
      [`/accounts/${accountId}/tokens/verify`]: ok({ id: "c".repeat(32), status: "disabled" }),
    });
    try {
      await expect(inactive.adapter.checkCredential()).rejects.toMatchObject({ reason: "INVALID_CREDENTIAL" });
    } finally {
      inactive.restore();
    }
  });

  it("refuses a malformed key before calling Cloudflare", () => {
    expect(() => createCloudflareAdapter("not json")).toThrow("CLOUDFLARE_CREDENTIAL_MALFORMED");
    expect(() => createCloudflareAdapter(JSON.stringify({ accountId: "short", apiToken: "x" }))).toThrow();
  });
});
