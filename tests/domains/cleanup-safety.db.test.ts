/**
 * cleanup outside batmail is safe.
 *
 * Fix DNS remembers what it did to each record (created, changed, adopted).
 * Cleanup deletes what it created and puts back what it changed, each only
 * while the record is exactly as batmail left it and no domain in use
 * needs it; the rest is listed for the owner. Provider cleanup never undoes
 * what a newer domain of the name set up or adopted, whichever connection
 * to the account it came through. Runs on the throwaway loopback Postgres
 * of the guarded migration validation; providers and DNS are in memory.
 */
import crypto from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { ProviderDnsRecord, ProviderDomainSnapshot } from "@/platform/email-providers/mail-provider";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

type FakeDomain = { name: string; sendingEnabled: boolean; receivingEnabled: boolean };

// One Resend account, whichever connection (key) reaches it.
const provider = vi.hoisted(() => ({
  domains: new Map<string, FakeDomain>(),
  records: new Map<string, ProviderDnsRecord[]>(),
  deletedDomains: [] as string[],
  removedWebhooks: [] as string[],
  // When set, a domain verifies only once this says its DNS is in place.
  dnsInPlace: null as null | ((providerDomainId: string) => boolean),
  /** While set, looking a name up at the provider waits for it. */
  gate: null as Promise<void> | null,
  reached: null as (() => void) | null,
}));

const dns = vi.hoisted(() => ({ fetchImpl: null as typeof fetch | null }));

vi.mock("@/platform/config/web-environment", () => ({
  getWebEnvironment: () => ({
    webhookBaseUrl: "https://hooks.cleanup.example",
    cloudflareDns: { token: "token", accountId: "abcdef0123456789abcdef0123456789" },
  }),
}));

// The install's Cloudflare DNS token reaches the zone in memory.
vi.mock("@/platform/email-providers/cloudflare/cloudflare-dns-provider", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/email-providers/cloudflare/cloudflare-dns-provider")>();
  class InMemoryCloudflareDns extends original.CloudflareDnsProvider {
    constructor(token: string, accountId: string) {
      super(token, accountId, ((input: RequestInfo | URL, init?: RequestInit) => {
        if (!dns.fetchImpl) throw new TypeError("no DNS host");
        return dns.fetchImpl(input, init);
      }) as typeof fetch);
    }
  }
  return { ...original, CloudflareDnsProvider: InMemoryCloudflareDns };
});

vi.mock("@/platform/email-providers/registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/email-providers/registry")>();
  const { MailProviderError } = await import("@/platform/email-providers/mail-provider");
  const snapshot = (id: string): ProviderDomainSnapshot => {
    const domain = provider.domains.get(id);
    if (!domain) throw new MailProviderError("PROVIDER_NOT_FOUND", false, "INVALID_INPUT");
    return {
      provider: "resend",
      id,
      name: domain.name,
      region: "us-east-1",
      verificationStatus: !provider.dnsInPlace || provider.dnsInPlace(id) ? "VERIFIED" : "PENDING",
      sendingEnabled: domain.sendingEnabled,
      receivingEnabled: domain.receivingEnabled,
      records: provider.records.get(id) ?? [],
    };
  };
  return {
    ...original,
    adapterFor(name: string) {
      if (name !== "resend") throw new Error("wrong adapter");
      return {
        provider: "resend",
        checkCredential: async () => ["receiving", "sending", "domain_setup"],
        domainSetup: {
          name: "resend",
          removeDeletesDomain: true,
          async findDomainByName(domainName: string) {
            if (provider.gate) {
              provider.reached?.();
              await provider.gate;
            }
            for (const [id, domain] of provider.domains) if (domain.name === domainName) return snapshot(id);
            return null;
          },
          async getDomain(id: string) {
            return snapshot(id);
          },
          async createDomain(domainName: string, input: { receivingEnabled: boolean; sendingEnabled: boolean }) {
            const id = `rd-${crypto.randomUUID()}`;
            provider.domains.set(id, { name: domainName, ...input });
            return snapshot(id);
          },
          async configureDomainCapabilities(id: string, input: { receivingEnabled: boolean; sendingEnabled: boolean }) {
            const domain = provider.domains.get(id);
            if (domain) Object.assign(domain, input);
            return snapshot(id);
          },
          async verifyDomain(id: string) {
            return snapshot(id);
          },
          async getWebhook(id: string) {
            return { provider: "resend", id, endpoint: "https://hooks.cleanup.example", status: "ENABLED", events: [] };
          },
          async findWebhookByEndpoint() {
            return null;
          },
          async configureWebhook(input: { providerWebhookId?: string | null; endpoint: string }) {
            return {
              provider: "resend",
              id: input.providerWebhookId ?? `wh-${crypto.randomUUID()}`,
              endpoint: input.endpoint,
              status: "ENABLED",
              events: ["email.received"],
              signingSecret: `whsec_${crypto.randomBytes(8).toString("hex")}`,
            };
          },
          async removeWebhook(id: string) {
            provider.removedWebhooks.push(id);
          },
          async removeDomain(id: string) {
            provider.deletedDomains.push(id);
            provider.domains.delete(id);
          },
          async deleteProviderDomain(id: string) {
            provider.deletedDomains.push(id);
            provider.domains.delete(id);
          },
          async releaseDomain() {},
        },
      };
    },
  };
});

import { prisma } from "@/platform/db/prisma";
import {
  configureCloudflareDnsControl,
  createDomainControl,
  previewCloudflareDnsControl,
  verifyDomainControl,
} from "@/modules/domains/infrastructure/domain-control";
import {
  archiveDomain,
  deleteDomain,
  describeDomainLifecycle,
  finishDomainCleanup,
  restoreDomain,
  verifyDomainOrRestore,
} from "@/modules/domains/infrastructure/domain-lifecycle";
import { credentialPurposeFor } from "@/platform/email-providers/registry";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { fakeCloudflareDns } from "./support/fake-cloudflare-dns";
import { testContext } from "../support/context";

const ctx = testContext();

describe("safe cleanup outside batmail", () => {
  const run = crypto.randomBytes(4).toString("hex");
  /** What Resend asks for: its sending MX and SPF, and DKIM. */
  const asked = (): ProviderDnsRecord[] => [
    { record: "SPF", name: "send", type: "MX", value: "feedback-smtp.us-east-1.amazonses.com", ttl: null, priority: 10, status: "PENDING" },
    { record: "SPF", name: "send", type: "TXT", value: "v=spf1 include:amazonses.com ~all", ttl: null, priority: null, status: "PENDING" },
    { record: "DKIM", name: "resend._domainkey", type: "TXT", value: "p=key", ttl: null, priority: null, status: "PENDING" },
  ];

  async function resendConnection(label: string) {
    return prisma.$transaction(async (transaction) => {
      const created = await transaction.providerConnection.create({
        data: {
          provider: "resend",
          name: `Resend ${label} ${run}`,
          capabilities: ["receiving", "sending", "domain_setup"],
          checkedAt: new Date(),
        },
      });
      const vaultItemId = await createVaultItem(transaction, ctx, {
        purpose: credentialPurposeFor("resend"),
        plaintext: "re_test_key",
      });
      await transaction.providerConnectionCredential.create({
        data: { connectionId: created.id, vaultItemId, verifiedAt: new Date() },
      });
      return created.id;
    });
  }

  /** A domain added through batmail (created at Resend), its zone in memory. */
  async function addDomain(label: string, zoneRecords: Parameters<typeof fakeCloudflareDns>[1] = []) {
    const name = `${label}.${run}.cleanup.example`;
    const zone = fakeCloudflareDns(name, zoneRecords);
    dns.fetchImpl = zone.fetchImpl;
    const connectionId = await resendConnection(label);
    const view = await createDomainControl(testContext(), {
      name,
      receiving: { provider: "resend", connectionId },
      sending: { provider: "resend", connectionId },
      fresh: true,
    });
    const setup = await prisma.domainProviderSetup.findFirstOrThrow({ where: { domainId: view.id } });
    provider.records.set(setup.providerDomainId!, asked());
    await prisma.account.create({ data: { domainId: view.id, emailAddress: `hello@${name}` } });
    return { name, domainId: view.id, connectionId, setupId: setup.id, providerDomainId: setup.providerDomainId!, zone };
  }

  const plan = (domainId: string) => describeDomainLifecycle(testContext(), domainId);
  const line = (record: { type: string; name: string; content: string; priority?: number | null }) =>
    `${record.type} ${record.name} ${record.content}${record.priority != null ? ` ${record.priority}` : ""}`;
  const changes = (domainId: string) =>
    prisma.dnsRecordChange.findMany({ where: { domainId }, orderBy: { createdAt: "asc" } });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("adds a domain, shows the DNS plan, fixes it without touching anything else, and verifies", async () => {
    const zoneName = `whole.${run}.cleanup.example`;
    const unrelated = [
      { type: "A", name: zoneName, content: "192.0.2.10" },
      { type: "CNAME", name: `www.${zoneName}`, content: zoneName },
      { type: "MX", name: `lists.${zoneName}`, content: "mx.example.net", priority: 5 },
      { type: "TXT", name: zoneName, content: "site-verification=abc123" },
      { type: "TXT", name: `_dmarc.${zoneName}`, content: "v=DMARC1; p=quarantine" },
    ];
    const ownSpf = { type: "TXT", name: `send.${zoneName}`, content: "v=spf1 include:_spf.example.net -all" };
    const live = await addDomain("whole", [...unrelated, ownSpf]);
    const before = live.zone.zone.filter((record) => record.name !== `send.${zoneName}`).map((record) => ({ ...record }));
    // The provider verifies only once its records are in the zone.
    provider.dnsInPlace = () =>
      live.zone.zone.some((record) => record.type === "MX" && record.name === `send.${zoneName}`) &&
      live.zone.zone.some((record) => record.type === "TXT" && record.name === `resend._domainkey.${zoneName}`) &&
      live.zone.zone.some((record) => record.type === "TXT" && record.name === `send.${zoneName}` && record.content.includes("include:amazonses.com"));
    try {
      await expect(verifyDomainControl(testContext(), live.domainId)).resolves.toMatchObject({ verification: { status: "PENDING" } });

      // The plan first: nothing is written by looking.
      const preview = await previewCloudflareDnsControl(testContext(), live.domainId);
      expect(live.zone.writes).toEqual([]);
      const actions = preview.records.map((record) => [record.action, record.type, record.name]);
      expect(actions).toEqual(
        expect.arrayContaining([
          ["CREATE", "MX", `send.${zoneName}`],
          ["UPDATE", "TXT", `send.${zoneName}`],
          ["CREATE", "TXT", `resend._domainkey.${zoneName}`],
        ]),
      );
      expect(preview.records.some((record) => record.action === "CONFLICT")).toBe(false);

      await configureCloudflareDnsControl(testContext(), live.domainId);
      // One SPF record at the name, the owner's terms and their -all kept.
      const spf = live.zone.zone.filter((record) => record.type === "TXT" && record.name === `send.${zoneName}`);
      expect(spf.map((record) => record.content)).toEqual(["v=spf1 include:_spf.example.net include:amazonses.com -all"]);
      // Every unrelated record exactly as it was.
      expect(live.zone.zone.filter((record) => record.name !== `send.${zoneName}` && record.name !== `resend._domainkey.${zoneName}`)).toEqual(before);
      expect(live.zone.writes.every((write) => write.name === `send.${zoneName}` || write.name === `resend._domainkey.${zoneName}`)).toBe(true);

      await expect(verifyDomainControl(testContext(), live.domainId)).resolves.toMatchObject({ verification: { status: "VERIFIED" } });
      expect(await prisma.domain.findUniqueOrThrow({ where: { id: live.domainId } })).toMatchObject({
        verified: true,
        verificationStatus: "VERIFIED",
      });
    } finally {
      provider.dnsInPlace = null;
    }
  });

  it("merges Resend's SPF into the owner's record, and remembers each write", async () => {
    const live = await addDomain("merge", [
      { type: "TXT", name: `send.merge.${run}.cleanup.example`, content: "v=spf1 include:_spf.google.com ~all" },
    ]);
    await configureCloudflareDnsControl(testContext(), live.domainId);
    const spf = live.zone.zone.filter((record) => record.type === "TXT" && record.name === `send.${live.name}`);
    expect(spf.map((record) => record.content)).toEqual(["v=spf1 include:_spf.google.com include:amazonses.com ~all"]);
    expect((await changes(live.domainId)).map((change) => [change.action, change.type, change.contentBefore])).toEqual([
      ["CREATED", "MX", null],
      ["MODIFIED", "TXT", "v=spf1 include:_spf.google.com ~all"],
      ["CREATED", "TXT", null],
      ["CREATED", "TXT", null],
    ]);
    // Fixing again changes nothing and adds no new history.
    const writes = live.zone.writes.length;
    await configureCloudflareDnsControl(testContext(), live.domainId);
    expect(live.zone.writes).toHaveLength(writes);
    expect(await changes(live.domainId)).toHaveLength(4);
    // DMARC came too, with the policy for a domain that sends.
    expect(live.zone.zone.find((record) => record.name === `_dmarc.${live.name}`)?.content).toBe("v=DMARC1; p=quarantine");
  });

  it("refuses to fix DNS beside two SPF records, writing and remembering nothing", async () => {
    const live = await addDomain("twospf", [
      { type: "TXT", name: `send.twospf.${run}.cleanup.example`, content: "v=spf1 include:_spf.google.com ~all" },
      { type: "TXT", name: `send.twospf.${run}.cleanup.example`, content: "v=spf1 include:mailgun.org ~all" },
    ]);
    await expect(configureCloudflareDnsControl(testContext(), live.domainId)).rejects.toMatchObject({ code: "DNS_RECORD_CONFLICT" });
    expect(live.zone.writes).toEqual([]);
    expect(await changes(live.domainId)).toEqual([]);
  });

  it("undoes only what it did, leaves a record changed outside since, and retries after a failure", async () => {
    const owner = [
      { type: "TXT", name: `send.undo.${run}.cleanup.example`, content: "v=spf1 include:_spf.google.com ~all" },
      { type: "TXT", name: `resend._domainkey.undo.${run}.cleanup.example`, content: "p=key" },
      { type: "MX", name: `undo.${run}.cleanup.example`, content: "aspmx.l.google.com", priority: 1 },
    ];
    const live = await addDomain("undo", owner);
    await configureCloudflareDnsControl(testContext(), live.domainId);
    const shown = await plan(live.domainId);
    const dnsOptions = shown.cleanup.filter((option) => option.kind === "dns_record");
    // Both changes were made in one transaction, so their order (newest
    // first, then by id) isn't fixed between runs.
    expect(dnsOptions).toHaveLength(3);
    expect(dnsOptions.map((option) => option.dns)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "revert", type: "TXT", removes: ["include:amazonses.com"] }),
        expect.objectContaining({ action: "delete", type: "MX", name: `send.${live.name}` }),
        expect.objectContaining({ action: "delete", type: "TXT", name: `_dmarc.${live.name}` }),
      ]),
    );
    // DKIM was already there: adopted, left to the owner.
    expect(shown.dnsRecords).toEqual([
      expect.objectContaining({ type: "TXT", name: `resend._domainkey.${live.name}`, reason: "adopted" }),
    ]);

    // The DNS host fails: archived, cleanup pending.
    live.zone.state.failWrites = true;
    const archived = await archiveDomain(testContext(), live.domainId, {
      cleanup: dnsOptions.map((option) => option.id),
      planHash: shown.planHash,
    });
    expect(archived).toMatchObject({ lifecycle: "ARCHIVED", cleanup: { pending: true, errorCode: "DNS_PROVIDER_TEMPORARILY_UNAVAILABLE" } });

    // Meanwhile the owner edits the SPF record outside batmail.
    const spf = live.zone.zone.find((record) => record.type === "TXT" && record.name === `send.${live.name}`)!;
    spf.content = "v=spf1 include:_spf.google.com include:amazonses.com include:mailgun.org ~all";
    live.zone.state.failWrites = false;
    await expect(finishDomainCleanup(testContext(), live.domainId)).resolves.toEqual({ pending: false, errorCode: null });

    // The MX and DMARC it created are gone; the SPF record and the owner's own stay.
    expect(live.zone.zone.map(line).sort()).toEqual(
      [
        `TXT send.${live.name} v=spf1 include:_spf.google.com include:amazonses.com include:mailgun.org ~all`,
        `TXT resend._domainkey.${live.name} p=key`,
        `MX ${live.name} aspmx.l.google.com 1`,
      ].sort(),
    );
    const rows = await changes(live.domainId);
    expect(rows.find((row) => row.type === "MX")).toMatchObject({ undoneAt: expect.any(Date) });
    expect(rows.find((row) => row.action === "MODIFIED")).toMatchObject({ undoneAt: null, undoRequestedAt: null });
    // Listed for the owner, saying what batmail added.
    const after = await plan(live.domainId);
    expect(after.dnsRecords).toContainEqual(
      expect.objectContaining({ type: "TXT", name: `send.${live.name}`, reason: "changed", removes: ["include:amazonses.com"] }),
    );
    expect(after.cleanup.filter((option) => option.kind === "dns_record")).toEqual([]);
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: "domain.dns.cloudflare.undo", targetId: live.domainId },
    });
    expect(audit.safeMetadata).toMatchObject({ dnsDeleteCount: 2, dnsEditCount: 0, pendingCount: 1 });
  });

  it("refuses a plan whose DNS changed after it was shown", async () => {
    const live = await addDomain("drift");
    await configureCloudflareDnsControl(testContext(), live.domainId);
    const shown = await plan(live.domainId);
    const mx = live.zone.zone.find((record) => record.type === "MX")!;
    mx.priority = 20;
    await expect(
      archiveDomain(testContext(), live.domainId, { cleanup: [], planHash: shown.planHash }),
    ).rejects.toMatchObject({ code: "DOMAIN_LIFECYCLE_PLAN_CHANGED" });
  });

  it("never undoes a record a domain in use needs", async () => {
    // Two domains in one zone: a subdomain in use relies on the same
    // sending MX.
    const live = await addDomain("needed");
    await configureCloudflareDnsControl(testContext(), live.domainId);
    const connectionId = await resendConnection("needed-sub");
    const sub = await prisma.domain.create({ data: { name: `sub.${live.name}` } });
    const subSetup = await prisma.domainProviderSetup.create({
      data: { domainId: sub.id, connectionId, provider: "resend", providerDomainId: `rd-sub-${run}` },
    });
    await prisma.domainDnsRecord.create({
      data: {
        domainId: sub.id,
        setupId: subSetup.id,
        providerRecord: "SPF",
        type: "MX",
        name: `send.${live.name}`,
        value: "feedback-smtp.us-east-1.amazonses.com",
        priority: 10,
        checkedAt: new Date(),
      },
    });
    const shown = await plan(live.domainId);
    expect(shown.cleanup.flatMap((option) => (option.dns ? [option.dns.type] : []))).toEqual(["TXT", "TXT", "TXT"]);
  });

  it("deletes an old archive while a newer domain of the name is active, touching nothing outside", async () => {
    const old = await addDomain("newer");
    await configureCloudflareDnsControl(testContext(), old.domainId);
    const first = await plan(old.domainId);
    await archiveDomain(testContext(), old.domainId, { cleanup: [], planHash: first.planHash });
    // Started afresh: a newer domain adopts Resend's domain.
    const connectionId = await resendConnection("newer2");
    const newer = await createDomainControl(testContext(), {
      name: old.name,
      receiving: { provider: "resend", connectionId },
      sending: { provider: "resend", connectionId },
      fresh: true,
    });
    const shown = await plan(old.domainId);
    expect(shown.cleanupBlocked).toBe("DOMAIN_NAME_IN_USE");
    expect(shown.cleanup).toEqual([]);
    const zoneBefore = old.zone.zone.map(line).sort();
    await expect(
      deleteDomain(testContext(), old.domainId, { confirmName: old.name, planHash: shown.planHash }),
    ).resolves.toMatchObject({ lifecycle: "DELETED", cleanup: { pending: false } });
    expect(old.zone.zone.map(line).sort()).toEqual(zoneBefore);
    expect(provider.domains.has(old.providerDomainId)).toBe(true);
    expect(await prisma.domain.findUniqueOrThrow({ where: { id: newer.id } })).toMatchObject({ lifecycle: "ACTIVE" });
  });

  it("never lets cleanup undo what a domain being added through another connection to the account adopts", async () => {
    // An archive is deleted with every cleanup ticked while the same name is
    // added afresh with another key to the same Resend account.
    const live = await addDomain("race");
    const archived = await plan(live.domainId);
    await archiveDomain(testContext(), live.domainId, { cleanup: [], planHash: archived.planHash });
    const shown = await plan(live.domainId);
    expect(shown.cleanup.length).toBeGreaterThan(0);
    const otherConnection = await resendConnection("race-other");
    let release = () => {};
    provider.gate = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => (provider.reached = resolve));
    const adding = createDomainControl(testContext(), {
      name: live.name,
      receiving: { provider: "resend", connectionId: otherConnection },
      sending: { provider: "resend", connectionId: otherConnection },
      fresh: true,
    });
    // The add holds the name while it asks Resend.
    await reached;
    provider.gate = null;
    // The delete commits (nothing stops it); its cleanup waits for the name.
    const deleting = deleteDomain(testContext(), live.domainId, {
      confirmName: live.name,
      cleanup: shown.cleanup.map((option) => option.id),
      planHash: shown.planHash,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await prisma.domain.findUniqueOrThrow({ where: { id: live.domainId } })).lifecycle).toBe("DELETED");
    release();
    const added = await adding;
    await expect(deleting).resolves.toMatchObject({
      lifecycle: "DELETED",
      cleanup: { pending: false, errorCode: "DOMAIN_NAME_IN_USE" },
    });
    // Resend's domain and the newer domain's setup are untouched.
    expect(provider.domains.has(live.providerDomainId)).toBe(true);
    expect(provider.deletedDomains).not.toContain(live.providerDomainId);
    const adopted = await prisma.domainProviderSetup.findFirstOrThrow({ where: { domainId: added.id } });
    expect(adopted.providerDomainId).toBe(live.providerDomainId);
    expect(await prisma.domain.findUniqueOrThrow({ where: { id: added.id } })).toMatchObject({ lifecycle: "ACTIVE" });
    // And the deleted domain's own choices are dropped, not left pending.
    const leftover = await prisma.domainProviderSetup.findMany({ where: { domainId: live.domainId } });
    expect(leftover.filter((setup) => (setup.providerState as { removing?: unknown } | null)?.removing)).toEqual([]);
    await expect(finishDomainCleanup(testContext(), live.domainId)).resolves.toEqual({ pending: false, errorCode: null });
  });

  it("refuses to add a name while the old domain's ticked cleanup is unfinished, changing nothing at the provider", async () => {
    const live = await addDomain("pending");
    await configureCloudflareDnsControl(testContext(), live.domainId);
    const shown = await plan(live.domainId);
    live.zone.state.failWrites = true;
    await archiveDomain(testContext(), live.domainId, {
      cleanup: shown.cleanup.filter((option) => option.kind === "dns_record").map((option) => option.id),
      planHash: shown.planHash,
    });
    const otherConnection = await resendConnection("pending-other");
    const domainsBefore = provider.domains.size;
    await expect(
      createDomainControl(testContext(), {
        name: live.name,
        receiving: { provider: "resend", connectionId: otherConnection },
        sending: null,
        fresh: true,
      }),
    ).rejects.toMatchObject({ code: "DOMAIN_CLEANUP_UNFINISHED" });
    expect(provider.domains.size).toBe(domainsBefore);
    // Giving up on the DNS cleanup frees the name.
    const pendingIds = (await changes(live.domainId)).filter((row) => row.undoRequestedAt).map((row) => `dns:${row.id}`);
    await expect(finishDomainCleanup(testContext(), live.domainId, { keep: pendingIds })).resolves.toEqual({
      pending: false,
      errorCode: null,
    });
    live.zone.state.failWrites = false;
  });

  it("restores after its DNS and Resend's domain were cleaned up, writing them afresh", async () => {
    const live = await addDomain("again");
    await configureCloudflareDnsControl(testContext(), live.domainId);
    const shown = await plan(live.domainId);
    await archiveDomain(testContext(), live.domainId, {
      cleanup: shown.cleanup.map((option) => option.id),
      planHash: shown.planHash,
    });
    expect(live.zone.zone).toEqual([]);
    expect(provider.domains.has(live.providerDomainId)).toBe(false);

    const restoring = await restoreDomain(testContext(), live.domainId, {
      receiving: { provider: "resend", connectionId: live.connectionId },
      sending: { provider: "resend", connectionId: live.connectionId },
    });
    // Set up again at Resend: verified at once here, or on the next check.
    expect(["RESTORING", "ACTIVE"]).toContain(restoring.lifecycle);
    const setup = await prisma.domainProviderSetup.findFirstOrThrow({ where: { domainId: live.domainId, archivedAt: null } });
    expect(setup.providerDomainId).not.toBe(live.providerDomainId);
    provider.records.set(setup.providerDomainId!, asked());
    if (restoring.lifecycle === "RESTORING") await verifyDomainOrRestore(testContext(), live.domainId);
    expect((await prisma.domain.findUniqueOrThrow({ where: { id: live.domainId } })).lifecycle).toBe("ACTIVE");
    await configureCloudflareDnsControl(testContext(), live.domainId);
    expect(live.zone.zone.map((record) => record.type).sort()).toEqual(["MX", "TXT", "TXT", "TXT"]);
    const rows = await changes(live.domainId);
    expect(rows.filter((row) => row.undoneAt)).toHaveLength(4);
    expect(rows.filter((row) => !row.undoneAt && row.action === "CREATED")).toHaveLength(4);
  });
});
