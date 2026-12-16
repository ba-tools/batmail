/**
 * Domains on provider connections, against a throwaway loopback
 * Postgres: mixed receiving and sending providers on one domain, one
 * connection per provider, defaults, compensation, staged key rotation,
 * removal guards, and sends frozen with their connection.
 *
 * The second provider here is a fake standing in for SES; its connection
 * has no stored key.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RequestContext } from "@/platform/context";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

type FakeDomain = {
  id: string;
  name: string;
  sendingEnabled: boolean;
  receivingEnabled: boolean;
};

const state = vi.hoisted(() => ({
  adapters: new Map<string, unknown>(),
  checkGate: null as Promise<void> | null,
  createGate: null as Promise<void> | null,
  // Called when a paused call reaches its gate.
  reached: null as (() => void) | null,
  checks: { capabilities: ["receiving", "sending", "domain_setup"] as string[] },
  keyAccount: new Map<string, string>(),
}));

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `contract-${bucket}`,
  putMailObject: async () => {},
  readMailObject: async () => new Uint8Array(),
  deleteMailObject: async () => {},
  headMailObject: async () => null,
  listMailObjects: async () => [],
}));

vi.mock("@/platform/email-providers/registry", async (importOriginal) => {
  const original = await importOriginal<
    typeof import("@/platform/email-providers/registry")
  >();
  return {
    ...original,
    isSupportedProvider: (value: string) => value === "resend" || value === "ses",
    supportedProviders: () => ["resend", "ses"],
    // A key "belongs" to the account named after its first segment.
    adapterFor(provider: string, secret: string) {
      return {
        provider,
        checkCredential: async () => {
          if (state.checkGate) {
            const paused = state.checkGate;
            state.checkGate = null;
            state.reached?.();
            await paused;
          }
          if (secret.startsWith("bad")) {
            const { MailProviderError } = await import("@/platform/email-providers/mail-provider");
            throw new MailProviderError("RESEND_INVALID_API_KEY", false, "INVALID_CREDENTIAL");
          }
          return state.checks.capabilities;
        },
        domainSetup: {
          getDomain: async (id: string) => {
            if (!id.startsWith(secret.split("_")[0])) {
              const { MailProviderError } = await import("@/platform/email-providers/mail-provider");
              throw new MailProviderError("RESEND_NOT_FOUND", false);
            }
            return { id };
          },
        },
      };
    },
  };
});

// Connections resolve to in-memory providers keyed by connection id.
vi.mock("@/modules/providers/infrastructure/provider-connections", async (importOriginal) => {
  const original = await importOriginal<
    typeof import("@/modules/providers/infrastructure/provider-connections")
  >();
  return {
    ...original,
    async resolveConnectionAdapter(ctx: RequestContext, connectionId: string) {
      const adapter = state.adapters.get(connectionId);
      if (!adapter) throw new original.ProviderConnectionError("CONNECTION_NOT_FOUND", 404);
      const { prisma } = await import("@/platform/db/prisma");
      return {
        connection: { id: connectionId, provider: "resend" },
        credentialId: await original.activeCredentialId(prisma, ctx, connectionId),
        adapter,
      };
    },
  };
});

import { prisma } from "@/platform/db/prisma";
import {
  changeDomainProviders,
  createDomainControl,
  DomainControlError,
} from "@/modules/domains/infrastructure/domain-control";
import { reserveOutboundMessage } from "@/modules/outbound/infrastructure/queue-outbound";
import {
  createProviderConnection,
  listProviderConnections,
  ProviderConnectionError,
  removeProviderConnection,
  retireProviderConnectionKey,
  rotateProviderConnectionKey,
  updateProviderConnection,
} from "@/modules/providers/infrastructure/provider-connections";
import { testContext } from "../support/context";

const ctx = testContext();

function fakeProvider(name: string, options: { failCreate?: boolean } = {}) {
  const domains = new Map<string, FakeDomain>();
  const removed: string[] = [];
  const record = (domain: FakeDomain) => ({
    provider: name,
    id: domain.id,
    name: domain.name,
    region: "test-1",
    verificationStatus: "PENDING" as const,
    sendingEnabled: domain.sendingEnabled,
    receivingEnabled: domain.receivingEnabled,
    records: [
      ...(domain.receivingEnabled
        ? [{ record: "Receiving", name: "@", type: "MX", value: `inbound.${name}.example.com`, ttl: null, priority: 10, status: "PENDING" as const }]
        : []),
      ...(domain.sendingEnabled
        ? [{ record: "DKIM", name: `${name}._domainkey`, type: "TXT", value: `p=${name}`, ttl: null, priority: null, status: "PENDING" as const }]
        : []),
    ],
  });
  return {
    domains,
    removed,
    adapter: {
      provider: name,
      checkCredential: async () => ["receiving", "sending", "domain_setup"],
      domainSetup: {
        name,
        async findDomainByName(domainName: string) {
          const found = [...domains.values()].find((domain) => domain.name === domainName);
          return found ? record(found) : null;
        },
        async createDomain(domainName: string, want: { sendingEnabled: boolean; receivingEnabled: boolean }) {
          if (state.createGate) {
            const paused = state.createGate;
            state.createGate = null;
            state.reached?.();
            await paused;
          }
          if (options.failCreate) {
            const { MailProviderError } = await import("@/platform/email-providers/mail-provider");
            throw new MailProviderError("PROVIDER_REJECTED", false);
          }
          const domain = { id: `${name}-${crypto.randomUUID()}`, name: domainName, ...want };
          domains.set(domain.id, domain);
          return record(domain);
        },
        async configureDomainCapabilities(id: string, want: { sendingEnabled: boolean; receivingEnabled: boolean }) {
          const domain = domains.get(id)!;
          Object.assign(domain, want);
          return record(domain);
        },
        async getDomain(id: string) {
          return record(domains.get(id)!);
        },
        async verifyDomain(id: string) {
          return record(domains.get(id)!);
        },
        async removeDomain(id: string) {
          removed.push(id);
          domains.delete(id);
        },
      },
    },
  };
}

describe("domains on provider connections", () => {
  const run = crypto.randomBytes(4).toString("hex");
  const logged: string[] = [];

  beforeAll(async () => {
    for (const method of ["error", "warn", "log"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
      });
    }
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  async function connection(provider: string, name: string, isDefault = false) {
    return prisma.providerConnection.create({
      data: {
        provider,
        name: `${name} ${run}`,
        isDefault,
        capabilities: ["receiving", "sending", "domain_setup"],
      },
    });
  }

  it("keeps a new key only after it's checked, and makes the first one of a provider its default", async () => {
    await expect(
      createProviderConnection(testContext(), { provider: "resend", name: `Bad ${run}`, secret: "bad_key_123" }),
    ).rejects.toMatchObject({ code: "PROVIDER_KEY_INVALID" });
    const first = await createProviderConnection(testContext(), {
      provider: "resend",
      name: `My Resend ${run}`,
      secret: "acct1_first_key",
    });
    const second = await createProviderConnection(testContext(), {
      provider: "resend",
      name: `Work Resend ${run}`,
      secret: "acct2_second_key",
    });
    expect(first.isDefault).toBe(true);
    expect(second.isDefault).toBe(false);
    expect(first.key).toMatchObject({ saved: true });
    await expect(
      createProviderConnection(testContext(), {
        provider: "resend",
        name: `my resend ${run}`,
        secret: "acct1_again",
      }),
    ).rejects.toMatchObject({ code: "CONNECTION_NAME_TAKEN" });

    const promoted = await updateProviderConnection(testContext(), second.id, { makeDefault: true });
    expect(promoted.isDefault).toBe(true);
    const views = await listProviderConnections(ctx);
    expect(views.filter((view) => view.provider === "resend" && view.isDefault)).toHaveLength(1);
    const text = JSON.stringify(views);
    expect(text).not.toContain("acct1_first_key");
    expect(text).not.toContain("acct2_second_key");
    expect(text).not.toContain("vaultItemId");
  });

  it("sets up a domain that receives through one provider and sends through another", async () => {
    const resend = fakeProvider("resend");
    const ses = fakeProvider("ses");
    const receiving = await connection("resend", "Receiving", false);
    const sending = await connection("ses", "Sending", true);
    state.adapters.set(receiving.id, resend.adapter);
    state.adapters.set(sending.id, ses.adapter);

    const domain = await createDomainControl(testContext(), {
      name: `Mixed-${run}.example.com`,
      receiving: { provider: "resend", connectionId: receiving.id },
      // The provider's default connection, picked without naming it.
      sending: { provider: "ses" },
      webhookBaseUrl: null,
    });

    expect(domain.name).toBe(`mixed-${run}.example.com`);
    expect(domain.receiving).toMatchObject({ id: receiving.id, provider: "resend" });
    expect(domain.sending).toMatchObject({ id: sending.id, provider: "ses" });
    expect(domain.setups).toHaveLength(2);
    // Each provider is asked only for its own direction.
    expect([...resend.domains.values()][0]).toMatchObject({ receivingEnabled: true, sendingEnabled: false });
    expect([...ses.domains.values()][0]).toMatchObject({ receivingEnabled: false, sendingEnabled: true });
    const bySetup = Object.fromEntries(domain.setups.map((setup) => [setup.provider, setup]));
    expect(bySetup.resend.serves).toEqual({ receiving: true, sending: false });
    expect(bySetup.ses.serves).toEqual({ receiving: false, sending: true });
    expect(bySetup.resend.dnsRecords.map((record) => record.type)).toEqual(["MX"]);
    expect(bySetup.ses.dnsRecords.map((record) => record.type)).toEqual(["TXT"]);
    expect(domain.capabilities).toEqual({ receiving: true, sending: true });

    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: "domain.create", targetId: domain.id },
    });
    expect(audit.safeMetadata).toMatchObject({ receivingProvider: "resend", sendingProvider: "ses" });

    // Mail sent from it is frozen with the sending connection.
    const account = await prisma.account.create({
      data: { domainId: domain.id, emailAddress: `me@${domain.name}` },
    });
    const reserved = await prisma.$transaction((transaction) =>
      reserveOutboundMessage(transaction, ctx, {
        accountId: account.id,
        to: ["ada@example.net"],
        subject: "Frozen",
        text: "Hello",
        clientIdempotencyKey: crypto.randomUUID(),
      }),
    );
    const attempt = await prisma.deliveryAttempt.findUniqueOrThrow({
      where: { id: reserved.deliveryAttemptId },
    });
    expect(attempt).toMatchObject({ provider: "ses", connectionId: sending.id });
  });

  it("refuses two connections of one provider on one domain", async () => {
    const a = await connection("resend", "Account A");
    const b = await connection("resend", "Account B");
    state.adapters.set(a.id, fakeProvider("resend").adapter);
    state.adapters.set(b.id, fakeProvider("resend").adapter);
    await expect(
      createDomainControl(testContext(), {
        name: `two-${run}.example.com`,
        receiving: { provider: "resend", connectionId: a.id },
        sending: { provider: "resend", connectionId: b.id },
        webhookBaseUrl: null,
      }),
    ).rejects.toMatchObject({ code: "DOMAIN_CONNECTIONS_CONFLICT" });
    expect(await prisma.domain.count({ where: { name: `two-${run}.example.com` } })).toBe(0);
  });

  it("supports none in one direction, and refuses none in both", async () => {
    const receiveOnly = await connection("resend", "Receive only");
    state.adapters.set(receiveOnly.id, fakeProvider("resend").adapter);
    const domain = await createDomainControl(testContext(), {
      name: `receive-only-${run}.example.com`,
      receiving: { provider: "resend", connectionId: receiveOnly.id },
      sending: null,
      webhookBaseUrl: null,
    });
    expect(domain.sending).toBeNull();
    expect(domain.capabilities.sending).toBe(false);
    const account = await prisma.account.create({
      data: { domainId: domain.id, emailAddress: `me@${domain.name}` },
    });
    await expect(
      prisma.$transaction((transaction) =>
        reserveOutboundMessage(transaction, ctx, {
          accountId: account.id,
          to: ["ada@example.net"],
          subject: "Nope",
          clientIdempotencyKey: crypto.randomUUID(),
        }),
      ),
    ).rejects.toMatchObject({ code: "SENDING_ACCOUNT_NOT_FOUND" });
    await expect(
      createDomainControl(testContext(), {
        name: `nothing-${run}.example.com`,
        receiving: null,
        sending: null,
        webhookBaseUrl: null,
      }),
    ).rejects.toMatchObject({ code: "DOMAIN_DIRECTION_REQUIRED" });
  });

  it("adds a domain with no provider, then sets it up once its providers are chosen", async () => {
    const ses = fakeProvider("ses");
    const both = await connection("ses", "Later both ways");
    state.adapters.set(both.id, ses.adapter);

    const added = await createDomainControl(testContext(), {
      name: `later-${run}.example.com`,
      receiving: null,
      sending: null,
      providersLater: true,
      webhookBaseUrl: null,
    });
    expect(added).toMatchObject({ receiving: null, sending: null, setups: [] });
    expect(added.capabilities).toEqual({ receiving: false, sending: false });
    expect(ses.domains.size).toBe(0);

    const chosen = await changeDomainProviders(testContext(), added.id, {
      receiving: { provider: "ses", connectionId: both.id },
      sending: { provider: "ses", connectionId: both.id },
      webhookBaseUrl: null,
    });
    expect(chosen.receiving).toMatchObject({ id: both.id, provider: "ses" });
    expect(chosen.sending).toMatchObject({ id: both.id, provider: "ses" });
    expect(chosen.setups).toHaveLength(1);
    expect(chosen.setups[0].serves).toEqual({ receiving: true, sending: true });
    expect(chosen.switchId).toBeNull();
    expect([...ses.domains.values()][0]).toMatchObject({ receivingEnabled: true, sendingEnabled: true });
  });

  it("undoes the providers it set up when another provider fails", async () => {
    const resend = fakeProvider("resend");
    const ses = fakeProvider("ses", { failCreate: true });
    const receiving = await connection("resend", "Undo receiving");
    const sending = await connection("ses", "Undo sending");
    state.adapters.set(receiving.id, resend.adapter);
    state.adapters.set(sending.id, ses.adapter);
    const failure = await createDomainControl(testContext(), {
      name: `undo-${run}.example.com`,
      receiving: { provider: "resend", connectionId: receiving.id },
      sending: { provider: "ses", connectionId: sending.id },
      webhookBaseUrl: null,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DomainControlError);
    expect(resend.removed).toHaveLength(1);
    expect(resend.domains.size).toBe(0);
    expect(await prisma.domain.count({ where: { name: `undo-${run}.example.com` } })).toBe(0);
  });

  it("rotates a key in stages and only for the same account", async () => {
    const created = await createProviderConnection(testContext(), {
      provider: "resend",
      name: `Rotating ${run}`,
      secret: "acct9_original",
    });
    // A domain already set up through it, at account "acct9".
    const domain = await prisma.domain.create({
      data: { name: `rotating-${run}.example.com`, receivingConnectionId: created.id, sendingConnectionId: created.id },
    });
    await prisma.domainProviderSetup.create({
      data: { domainId: domain.id, connectionId: created.id, provider: "resend", providerDomainId: "acct9-domain" },
    });

    await expect(rotateProviderConnectionKey(testContext(), created.id, "acct9_original")).rejects.toMatchObject({
      code: "CONNECTION_KEY_UNCHANGED",
    });
    await expect(rotateProviderConnectionKey(testContext(), created.id, "acct7_elsewhere")).rejects.toMatchObject({
      code: "CONNECTION_KEY_OTHER_ACCOUNT",
    });
    state.checks.capabilities = ["sending"];
    await expect(rotateProviderConnectionKey(testContext(), created.id, "acct9_sending_only")).rejects.toMatchObject({
      code: "PROVIDER_KEY_PERMISSION_DENIED",
    });
    state.checks.capabilities = ["receiving", "sending", "domain_setup"];

    const rotated = await rotateProviderConnectionKey(testContext(), created.id, "acct9_replacement");
    expect(rotated.key.versions.map((version) => version.status).sort()).toEqual(["ACTIVE", "RETIRING"]);
    const retiring = rotated.key.versions.find((version) => version.status === "RETIRING")!;
    const retired = await retireProviderConnectionKey(testContext(), created.id, retiring.id);
    expect(retired.key.versions.map((version) => version.status)).toEqual(["ACTIVE"]);
    const history = await prisma.providerConnectionCredential.findMany({ where: { connectionId: created.id } });
    expect(history.map((row) => row.status).sort()).toEqual(["ACTIVE", "RETIRED"]);
    expect(history.find((row) => row.status === "RETIRED")!.vaultItemId).toBeNull();

    // In use: can't be removed.
    await expect(removeProviderConnection(testContext(), created.id)).rejects.toBeInstanceOf(ProviderConnectionError);
  });

  it("removes an unused connection only when no mail is still moving through it", async () => {
    const created = await createProviderConnection(testContext(), {
      provider: "resend",
      name: `Spare ${run}`,
      secret: "acct5_spare",
    });
    const domain = await prisma.domain.create({ data: { name: `spare-${run}.example.com` } });
    const receipt = await prisma.inboundReceipt.create({
      data: {
        domainId: domain.id,
        connectionId: created.id,
        provider: "resend",
        providerEmailId: `spare-${run}`,
        source: "webhook",
        status: "pending",
      },
    });
    await expect(removeProviderConnection(testContext(), created.id)).rejects.toMatchObject({
      code: "CONNECTION_BUSY",
    });
    await prisma.inboundReceipt.update({ where: { id: receipt.id }, data: { status: "completed" } });
    await removeProviderConnection(testContext(), created.id);
    const row = await prisma.providerConnection.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.status).toBe("REMOVED");
    const keys = await prisma.providerConnectionCredential.findMany({ where: { connectionId: created.id } });
    expect(keys.every((key) => key.status === "RETIRED" && key.vaultItemId === null)).toBe(true);
    expect((await listProviderConnections(ctx)).some((view) => view.id === created.id)).toBe(false);
  });

  function gate() {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      state.reached = resolve;
    });
    return { promise, open, reached };
  }

  it("refuses a rotation when a domain was set up with the old key meanwhile", async () => {
    const created = await createProviderConnection(testContext(), {
      provider: "resend",
      name: `Racing rotation ${run}`,
      secret: "acct3_old",
    });
    state.adapters.set(created.id, fakeProvider("resend").adapter);
    const paused = gate();
    state.checkGate = paused.promise;
    const rotation = rotateProviderConnectionKey(testContext(), created.id, "acct4_other").catch(
      (error: unknown) => error,
    );
    // While the new key is being checked, the first domain is set up with the old one.
    await paused.reached;
    const domain = await createDomainControl(testContext(), {
      name: `racing-${run}.example.com`,
      receiving: { provider: "resend", connectionId: created.id },
      sending: { provider: "resend", connectionId: created.id },
      webhookBaseUrl: null,
    });
    paused.open();
    expect(await rotation).toMatchObject({ code: "CONNECTION_BUSY" });
    const active = await prisma.providerConnectionCredential.findMany({
      where: { connectionId: created.id, status: "ACTIVE" },
    });
    expect(active).toHaveLength(1);
    expect(domain.setups).toHaveLength(1);
  });

  it("refuses to save a domain whose connection's key was replaced while it was set up", async () => {
    const created = await createProviderConnection(testContext(), {
      provider: "resend",
      name: `Racing domain ${run}`,
      secret: "acct6_old",
    });
    const provider = fakeProvider("resend");
    state.adapters.set(created.id, provider.adapter);
    const paused = gate();
    state.createGate = paused.promise;
    const creation = createDomainControl(testContext(), {
      name: `replaced-${run}.example.com`,
      receiving: { provider: "resend", connectionId: created.id },
      sending: null,
      webhookBaseUrl: null,
    }).catch((error: unknown) => error);
    await paused.reached;
    // No domain uses it yet, so the rotation goes through.
    await rotateProviderConnectionKey(testContext(), created.id, "acct6_new");
    paused.open();
    expect(await creation).toMatchObject({ code: "DOMAIN_CONNECTION_CHANGED" });
    expect(await prisma.domain.count({ where: { name: `replaced-${run}.example.com` } })).toBe(0);
    // The provider-side domain made with the old key is undone.
    expect(provider.removed).toHaveLength(1);
  });

  it("keeps one default when the default connection is removed", async () => {
    const providerName = "ses";
    const first = await prisma.providerConnection.create({
      data: { provider: providerName, name: `Default to remove ${run}`, isDefault: false, capabilities: ["sending"] },
    });
    const second = await prisma.providerConnection.create({
      data: { provider: providerName, name: `Next default ${run}`, capabilities: ["sending"] },
    });
    // Make the first the only default for this provider.
    await prisma.providerConnection.updateMany({
      where: { provider: providerName, isDefault: true },
      data: { isDefault: false },
    });
    await prisma.providerConnection.update({ where: { id: first.id }, data: { isDefault: true } });
    await removeProviderConnection(testContext(), first.id);
    const defaults = await prisma.providerConnection.findMany({
      where: { provider: providerName, isDefault: true },
    });
    expect(defaults).toHaveLength(1);
    // The oldest remaining live one; a domain added without naming one gets it.
    const expected = await prisma.providerConnection.findFirstOrThrow({
      where: { provider: providerName, status: "ACTIVE" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    expect(defaults[0].id).toBe(expected.id);
    state.adapters.set(expected.id, fakeProvider("ses").adapter);
    state.adapters.set(second.id, fakeProvider("ses").adapter);
    const domain = await createDomainControl(testContext(), {
      name: `after-default-${run}.example.com`,
      receiving: null,
      sending: { provider: providerName },
      webhookBaseUrl: null,
    });
    expect(domain.sending?.id).toBe(expected.id);
  });

  it("keeps exactly one default when B is made default while it is being removed", async () => {
    // One interleaving: removal reads B (not default), a make-default of
    // B completes, then removal goes on. A row lock on B's key, which only
    // removal touches, pauses removal between its read and its first write.
    const provider = "resend";
    await prisma.providerConnection.updateMany({
      where: { provider, isDefault: true },
      data: { isDefault: false },
    });
    const a = await prisma.providerConnection.create({
      data: { provider, name: `Race A ${run}`, isDefault: true, capabilities: ["receiving"] },
    });
    const b = await createProviderConnection(testContext(), {
      provider,
      name: `Race B ${run}`,
      secret: "acct8_race_b",
    });
    const key = await prisma.providerConnectionCredential.findFirstOrThrow({
      where: { connectionId: b.id, status: "ACTIVE" },
    });

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = prisma.$transaction(
      async (transaction) => {
        await transaction.$queryRaw`
          SELECT id FROM public.provider_connection_credentials WHERE id = ${key.id}::uuid FOR UPDATE
        `;
        locked();
        await held;
      },
      { timeout: 30_000 },
    );
    await isLocked;
    const removal = removeProviderConnection(testContext(), b.id).catch((error: unknown) => error);
    // Give removal time to read and reach the held key row.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const promotion = updateProviderConnection(testContext(), b.id, { makeDefault: true }).catch(
      (error: unknown) => error,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await holder;
    await Promise.all([removal, promotion]);

    const live = await prisma.providerConnection.findMany({
      where: { provider, status: "ACTIVE" },
    });
    expect((await prisma.providerConnection.findUniqueOrThrow({ where: { id: b.id } })).status).toBe("REMOVED");
    expect(live.filter((connection) => connection.isDefault)).toHaveLength(1);
    expect(live.find((connection) => connection.isDefault)?.id).toBe(a.id);
  });

  it("never logs or audits a key", async () => {
    const audit = JSON.stringify(await prisma.auditEvent.findMany());
    for (const secret of ["acct1_first_key", "acct2_second_key", "acct9_original", "acct9_replacement", "acct5_spare"]) {
      expect(audit).not.toContain(secret);
      expect(logged.join("\n")).not.toContain(secret);
    }
  });
});
