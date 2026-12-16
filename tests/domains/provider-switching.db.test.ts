/**
 * Switching providers on a throwaway loopback Postgres: changing an
 * existing domain's providers without losing mail, finishing the switch,
 * and strict sending (no idempotency window) never sending twice.
 */
import crypto from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

type Want = { sendingEnabled: boolean; receivingEnabled: boolean };

const state = vi.hoisted(() => ({ adapters: new Map<string, unknown>() }));

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `switch-${bucket}`,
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
  return { ...original, isSupportedProvider: (value: string) => ["resend", "cloudflare", "ses"].includes(value) };
});

vi.mock("@/modules/providers/infrastructure/provider-connections", async (importOriginal) => {
  const original = await importOriginal<
    typeof import("@/modules/providers/infrastructure/provider-connections")
  >();
  return {
    ...original,
    async resolveConnectionAdapter(_ctx: unknown, connectionId: string) {
      const adapter = state.adapters.get(connectionId);
      if (!adapter) throw new original.ProviderConnectionError("CONNECTION_NOT_FOUND", 404);
      return { connection: { id: connectionId, provider: "resend" }, credentialId: null, adapter };
    },
  };
});

import { prisma } from "@/platform/db/prisma";
import {
  changeDomainProviders,
  clearRetiredRecords,
  createDomainControl,
  finishProviderSwitch,
  refreshDomainControl,
} from "@/modules/domains/infrastructure/domain-control";
import {
  enqueueCatchUpJobs,
  scheduleDropBoxPolls,
} from "@/modules/maintenance/infrastructure/reconciliation-scheduler";
import { removeProviderConnection } from "@/modules/providers/infrastructure/provider-connections";
import { catchUpReceivedMail } from "@/modules/inbound/infrastructure/catch-up";
import { deliverAttempt } from "@/modules/outbound/infrastructure/deliver-attempt";
import { reserveOutboundMessage } from "@/modules/outbound/infrastructure/queue-outbound";
import { ProviderSendError, type SendingProvider } from "@/platform/email-providers/capabilities";
import { readNoticeQueues } from "@/modules/inbound/infrastructure/notice-queue";
import { createSesHarness } from "../providers/support/ses-harness";
import { testContext, testSystemContext } from "../support/context";

const ctx = testContext();

/** A provider that remembers what it was asked to serve. */
function fakeProvider(name: string) {
  const domains = new Map<string, { id: string; name: string } & Want>();
  const record = (domain: { id: string; name: string } & Want) => ({
    provider: name,
    id: domain.id,
    name: domain.name,
    region: null,
    verificationStatus: "VERIFIED" as const,
    sendingEnabled: domain.sendingEnabled,
    receivingEnabled: domain.receivingEnabled,
    records: [
      ...(domain.receivingEnabled
        ? [{ record: "Receiving", name: "@", type: "MX", value: `inbound.${name}.example.com`, ttl: null, priority: 10, status: "VERIFIED" as const }]
        : []),
      ...(domain.sendingEnabled
        ? [{ record: "DKIM", name: `${name}._domainkey`, type: "TXT", value: `p=${name}`, ttl: null, priority: null, status: "VERIFIED" as const }]
        : []),
    ],
  });
  const listed: string[] = [];
  return {
    domains,
    listed,
    adapter: {
      provider: name,
      checkCredential: async () => ["receiving", "sending", "domain_setup"],
      receiving: {
        provider: name,
        maxRawBytes: 1_000_000,
        trustedAuthServIds: [],
        fetchRaw: async () => {
          throw new Error("not in this suite");
        },
        acknowledge: async () => {},
        listRecent: async () => {
          listed.push(name);
          return { notices: [] };
        },
      },
      domainSetup: {
        name,
        findDomainByName: async (domainName: string) => {
          const found = [...domains.values()].find((domain) => domain.name === domainName);
          return found ? record(found) : null;
        },
        createDomain: async (domainName: string, want: Want) => {
          const domain = { id: `${name}-${crypto.randomUUID()}`, name: domainName, ...want };
          domains.set(domain.id, domain);
          return record(domain);
        },
        configureDomainCapabilities: async (id: string, want: Want) => {
          Object.assign(domains.get(id)!, want);
          return record(domains.get(id)!);
        },
        getDomain: async (id: string) => record(domains.get(id)!),
        verifyDomain: async (id: string) => record(domains.get(id)!),
        removeDomain: async (id: string) => {
          domains.delete(id);
        },
      },
    },
  };
}


type TestContext = Parameters<typeof finishProviderSwitch>[0];

/** The owner finishes the switch they see (its id from the domain). */
async function finishSwitch(ctx: TestContext, domainId: string) {
  const rows = await prisma.domainProviderSetup.findMany({ where: { domainId }, select: { providerState: true } });
  const switchId =
    rows.map((row) => (row.providerState as { switchId?: string } | null)?.switchId).find(Boolean) ?? crypto.randomUUID();
  return finishProviderSwitch(ctx, domainId, switchId);
}

/** The owner confirms the records they are shown as removed. */
async function clearListed(ctx: TestContext, domainId: string) {
  const rows = await prisma.domainProviderSetup.findMany({ where: { domainId }, select: { providerState: true } });
  const records = rows.flatMap(
    (row) =>
      (row.providerState as { retiredRecords?: Array<{ type: string; name: string; value: string; priority: number | null }> } | null)
        ?.retiredRecords ?? [],
  );
  return clearRetiredRecords(ctx, domainId, records);
}

describe("changing a domain's providers", () => {
  const run = crypto.randomBytes(4).toString("hex");

  async function connection(provider: string, name: string, isDefault = true) {
    return prisma.providerConnection.create({
      data: { provider, name: `${name} ${run}`, isDefault, capabilities: ["receiving", "sending", "domain_setup"] },
    });
  }

  it("moves receiving to Cloudflare while the old provider keeps taking mail until the switch is finished", async () => {
    const resend = fakeProvider("resend");
    const cloudflare = fakeProvider("cloudflare");
    const resendConnection = await connection("resend", "Resend");
    const cloudflareConnection = await connection("cloudflare", "Cloudflare");
    state.adapters.set(resendConnection.id, resend.adapter);
    state.adapters.set(cloudflareConnection.id, cloudflare.adapter);
    const domain = await createDomainControl(testContext(), {
      name: `move-${run}.example.com`,
      receiving: { provider: "resend" },
      sending: { provider: "resend" },
      webhookBaseUrl: null,
    });
    await prisma.account.create({ data: { domainId: domain.id, emailAddress: `me@${domain.name}` } });
    // Mail announced through Resend before the move.
    const inFlight = await prisma.inboundReceipt.create({
      data: {
        domainId: domain.id,
        connectionId: resendConnection.id,
        provider: "resend",
        providerEmailId: `in-flight-${run}`,
        source: "webhook",
        status: "pending",
      },
    });

    const moved = await changeDomainProviders(testContext(), domain.id, {
      receiving: { provider: "cloudflare" },
      sending: { provider: "resend" },
      webhookBaseUrl: null,
    });
    expect(moved.receiving?.provider).toBe("cloudflare");
    expect(moved.sending?.provider).toBe("resend");
    const old = moved.setups.find((setup) => setup.provider === "resend")!;
    const next = moved.setups.find((setup) => setup.provider === "cloudflare")!;
    expect(old).toMatchObject({ switching: true, serves: { receiving: true, sending: true } });
    expect(next).toMatchObject({ switching: false, serves: { receiving: true, sending: false } });
    // Resend still receives; Cloudflare is asked only to receive.
    expect([...resend.domains.values()][0]).toMatchObject({ receivingEnabled: true, sendingEnabled: true });
    expect([...cloudflare.domains.values()][0]).toMatchObject({ receivingEnabled: true, sendingEnabled: false });
    // The receipt keeps its own connection.
    expect((await prisma.inboundReceipt.findUniqueOrThrow({ where: { id: inFlight.id } })).connectionId).toBe(
      resendConnection.id,
    );
    // Catch-up reads both while switching.
    await catchUpReceivedMail(ctx, { domainId: domain.id });
    expect([...resend.listed, ...cloudflare.listed].sort()).toEqual(["cloudflare", "resend"]);
    // A second change waits for this one to finish.
    await expect(
      changeDomainProviders(testContext(), domain.id, { receiving: { provider: "resend" }, sending: null, webhookBaseUrl: null }),
    ).rejects.toMatchObject({ code: "DOMAIN_SWITCH_UNFINISHED" });

    const finished = await finishSwitch(testContext(), domain.id);
    expect([...resend.domains.values()][0]).toMatchObject({ receivingEnabled: false, sendingEnabled: true });
    const after = finished.setups.find((setup) => setup.provider === "resend")!;
    expect(after).toMatchObject({ switching: false, serves: { receiving: false, sending: true } });
    const row = await prisma.domainProviderSetup.findFirstOrThrow({ where: { domainId: domain.id, provider: "resend" } });
    expect(row.receivingEnabled).toBe(false);
    expect(Date.parse((row.providerState as { drainUntil: string }).drainUntil)).toBeGreaterThan(
      Date.now() + 13 * 24 * 60 * 60 * 1000,
    );
    // Mail that reached Resend before the end still comes in for two weeks.
    resend.listed.length = 0;
    cloudflare.listed.length = 0;
    await catchUpReceivedMail(ctx, { domainId: domain.id });
    expect([...resend.listed, ...cloudflare.listed].sort()).toEqual(["cloudflare", "resend"]);
    await expect(finishSwitch(testContext(), domain.id)).rejects.toMatchObject({ code: "DOMAIN_SWITCH_NOT_STARTED" });

    const audit = await prisma.auditEvent.findMany({
      where: { targetId: domain.id, action: { in: ["domain.providers.change", "domain.providers.finish_switch"] } },
    });
    expect(audit.map((event) => event.action).sort()).toEqual(["domain.providers.change", "domain.providers.finish_switch"]);
  });

  it("keeps the old sender for frozen sends until they're out, then lists the records it no longer needs", async () => {
    const resend = fakeProvider("resend");
    const cloudflare = fakeProvider("cloudflare");
    const resendConnection = await connection("resend", "Resend both", false);
    const cloudflareConnection = await connection("cloudflare", "Cloudflare send", false);
    state.adapters.set(resendConnection.id, resend.adapter);
    state.adapters.set(cloudflareConnection.id, cloudflare.adapter);
    const domain = await createDomainControl(testContext(), {
      name: `send-move-${run}.example.com`,
      receiving: { provider: "resend", connectionId: resendConnection.id },
      sending: { provider: "resend", connectionId: resendConnection.id },
      webhookBaseUrl: null,
    });
    const account = await prisma.account.create({
      data: { domainId: domain.id, emailAddress: `me@send-move-${run}.example.com` },
    });
    // A send already frozen with Resend.
    const thread = await prisma.thread.create({ data: {} });
    const message = await prisma.message.create({
      data: { threadId: thread.id, sendingAccountId: account.id, direction: "OUTBOUND", status: "READY", readyAt: new Date(), provider: "resend", fromAddress: account.emailAddress, subject: "Frozen" },
    });
    const frozen = await prisma.deliveryAttempt.create({
      data: { messageId: message.id, attemptNumber: 1, status: "QUEUED", provider: "resend", connectionId: resendConnection.id, providerIdempotencyKey: `batmail-${crypto.randomUUID()}`, requestHash: "a".repeat(64) },
    });

    const moved = await changeDomainProviders(testContext(), domain.id, {
      receiving: { provider: "resend", connectionId: resendConnection.id },
      sending: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      webhookBaseUrl: null,
    });
    // Resend still sends for the domain, so the frozen send can go out.
    expect([...resend.domains.values()][0]).toMatchObject({ receivingEnabled: true, sendingEnabled: true });
    expect(moved.setups.find((setup) => setup.provider === "resend")).toMatchObject({
      switching: true,
      serves: { receiving: true, sending: true },
    });
    // Its connection is still in use.
    await expect(removeProviderConnection(testContext(), resendConnection.id)).rejects.toMatchObject({
      code: "CONNECTION_IN_USE",
    });
    await expect(finishSwitch(testContext(), domain.id)).rejects.toMatchObject({ code: "DOMAIN_SENDS_IN_FLIGHT" });

    await prisma.deliveryAttempt.update({
      where: { id: frozen.id },
      data: { status: "ACCEPTED", providerMessageId: `re-${run}`, acceptedAt: new Date() },
    });
    const finished = await finishSwitch(testContext(), domain.id);
    expect([...resend.domains.values()][0]).toMatchObject({ receivingEnabled: true, sendingEnabled: false });
    const old = finished.setups.find((setup) => setup.provider === "resend")!;
    expect(old).toMatchObject({ switching: false, serves: { receiving: true, sending: false } });
    // The DKIM record Resend no longer needs is listed, though Resend still receives.
    expect(old.retiredRecords).toEqual([expect.objectContaining({ type: "TXT", name: "resend._domainkey" })]);
    expect(old.dnsRecords.map((record) => record.type)).toEqual(["MX"]);
    // A refresh doesn't lose that list; the owner clears it.
    const refreshed = await refreshDomainControl(testContext(), domain.id);
    expect(refreshed.setups.find((setup) => setup.provider === "resend")!.retiredRecords).toHaveLength(1);
    const cleared = await clearListed(testContext(), domain.id);
    expect(cleared.setups.every((setup) => setup.retiredRecords.length === 0)).toBe(true);
  });

  it("keeps an old Cloudflare drop box on the schedule while it drains, and its connection in use", async () => {
    const resend = fakeProvider("resend");
    const cloudflare = fakeProvider("cloudflare");
    const cloudflareConnection = await connection("cloudflare", "Cloudflare away", false);
    const resendConnection = await connection("resend", "Resend to", false);
    state.adapters.set(cloudflareConnection.id, cloudflare.adapter);
    state.adapters.set(resendConnection.id, resend.adapter);
    const domain = await createDomainControl(testContext(), {
      name: `drain-${run}.example.com`,
      receiving: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      sending: null,
      webhookBaseUrl: null,
    });
    await prisma.account.create({ data: { domainId: domain.id, emailAddress: `me@drain-${run}.example.com` } });
    await changeDomainProviders(testContext(), domain.id, {
      receiving: { provider: "resend", connectionId: resendConnection.id },
      sending: null,
      webhookBaseUrl: null,
    });
    await finishSwitch(testContext(), domain.id);
    const setup = await prisma.domainProviderSetup.findFirstOrThrow({ where: { domainId: domain.id, provider: "cloudflare" } });
    expect(setup.receivingEnabled).toBe(false);

    // The scheduler still picks it up, and the job reads the old drop box.
    const before = await prisma.job.count({ where: { type: "mail.catch_up_domain", payload: { path: ["domainId"], equals: domain.id } } });
    await scheduleDropBoxPolls(testSystemContext());
    await enqueueCatchUpJobs(ctx, { idempotencyScope: `test-${run}` });
    const jobs = await prisma.job.findMany({
      where: { type: "mail.catch_up_domain", payload: { path: ["domainId"], equals: domain.id } },
    });
    expect(jobs.length - before).toBe(2);
    cloudflare.listed.length = 0;
    await catchUpReceivedMail(ctx, { domainId: domain.id, pollingOnly: false });
    expect(cloudflare.listed).toContain("cloudflare");

    // Its key is needed to collect that mail: not removable while draining.
    await expect(removeProviderConnection(testContext(), cloudflareConnection.id)).rejects.toMatchObject({
      code: "CONNECTION_IN_USE",
    });
    // The database refuses too, whatever the caller.
    await expect(
      prisma.providerConnection.update({
        where: { id: cloudflareConnection.id },
        data: { status: "REMOVED", removedAt: new Date(), isDefault: false },
      }),
    ).rejects.toThrow();
    // Once the drain is over, it can go.
    await prisma.domainProviderSetup.update({
      where: { id: setup.id },
      data: { providerState: { ...(setup.providerState as object), drainUntil: new Date(Date.now() - 1000).toISOString() } },
    });
    await removeProviderConnection(testContext(), cloudflareConnection.id);
  });
});

describe("finishing and reserving a switch", () => {
  const run = crypto.randomBytes(4).toString("hex");
  async function connection(provider: string, name: string) {
    return prisma.providerConnection.create({
      data: { provider, name: `${name} ${run}`, capabilities: ["receiving", "sending", "domain_setup"] },
    });
  }
  function gate() {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
  }
  async function domainOn(name: string, resendId: string) {
    return createDomainControl(testContext(), {
      name: `${name}-${run}.example.com`,
      receiving: { provider: "resend", connectionId: resendId },
      sending: { provider: "resend", connectionId: resendId },
      webhookBaseUrl: null,
    });
  }

  it("lets a send being reserved finish through the old sender before the switch can finish", async () => {
    const resend = fakeProvider("resend");
    const cloudflare = fakeProvider("cloudflare");
    const resendConnection = await connection("resend", "Reserve old");
    const cloudflareConnection = await connection("cloudflare", "Reserve new");
    state.adapters.set(resendConnection.id, resend.adapter);
    state.adapters.set(cloudflareConnection.id, cloudflare.adapter);
    const domain = await domainOn("reserve", resendConnection.id);
    const account = await prisma.account.create({
      data: { domainId: domain.id, emailAddress: `me@reserve-${run}.example.com` },
    });
    const reserve = (transaction: Parameters<typeof reserveOutboundMessage>[0]) =>
      reserveOutboundMessage(transaction, ctx, {
        accountId: account.id,
        to: ["ada@example.net"],
        subject: "Mid-switch",
        text: "Hi",
        clientIdempotencyKey: crypto.randomUUID(),
      });

    // A reservation through Resend is still open when the switch starts.
    const held = gate();
    let reserved!: () => void;
    const isReserved = new Promise<void>((resolve) => (reserved = resolve));
    const reservation = prisma.$transaction(
      async (transaction) => {
        const result = await reserve(transaction);
        reserved();
        await held.promise;
        return result;
      },
      { timeout: 30_000 },
    );
    await isReserved;
    const change = changeDomainProviders(testContext(), domain.id, {
      receiving: { provider: "resend", connectionId: resendConnection.id },
      sending: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      webhookBaseUrl: null,
    });
    // The switch waits for the open reservation before it commits.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await prisma.domain.findUniqueOrThrow({ where: { id: domain.id } })).sendingConnectionId).toBe(
      resendConnection.id,
    );
    held.open();
    const first = await reservation;
    await change;
    const pinned = await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: first.deliveryAttemptId } });
    expect(pinned).toMatchObject({ provider: "resend", connectionId: resendConnection.id, status: "QUEUED" });
    // Finish sees it and waits; Resend keeps sending for the domain.
    await expect(finishSwitch(testContext(), domain.id)).rejects.toMatchObject({ code: "DOMAIN_SENDS_IN_FLIGHT" });
    expect([...resend.domains.values()][0]).toMatchObject({ sendingEnabled: true });

    // A reservation after the switch goes through the new sender.
    const second = await prisma.$transaction((transaction) => reserve(transaction));
    expect(await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: second.deliveryAttemptId } })).toMatchObject({
      provider: "cloudflare",
      connectionId: cloudflareConnection.id,
    });
  });

  it("never lists a record that is needed again after a round trip", async () => {
    const resend = fakeProvider("resend");
    const cloudflare = fakeProvider("cloudflare");
    const resendConnection = await connection("resend", "Round old");
    const cloudflareConnection = await connection("cloudflare", "Round new");
    state.adapters.set(resendConnection.id, resend.adapter);
    state.adapters.set(cloudflareConnection.id, cloudflare.adapter);
    const domain = await domainOn("round", resendConnection.id);
    const move = (sendingId: string, provider: string) =>
      changeDomainProviders(testContext(), domain.id, {
        receiving: { provider: "resend", connectionId: resendConnection.id },
        sending: { provider, connectionId: sendingId },
        webhookBaseUrl: null,
      });
    await move(cloudflareConnection.id, "cloudflare");
    const away = await finishSwitch(testContext(), domain.id);
    expect(away.setups.find((setup) => setup.provider === "resend")!.retiredRecords).toHaveLength(1);
    // Back to Resend for sending, before the owner cleaned up.
    await move(resendConnection.id, "resend");
    const back = await finishSwitch(testContext(), domain.id);
    const resendSetup = back.setups.find((setup) => setup.provider === "resend")!;
    expect(resendSetup.serves).toEqual({ receiving: true, sending: true });
    expect(resendSetup.dnsRecords.map((record) => record.type).sort()).toEqual(["MX", "TXT"]);
    // Its DKIM is needed again: not on any "no longer needed" list.
    const listed = back.setups.flatMap((setup) => setup.retiredRecords);
    expect(listed.some((record) => record.name === "resend._domainkey")).toBe(false);
    // Cloudflare's sending records are the ones no longer needed now.
    expect(back.setups.find((setup) => setup.provider === "cloudflare")!.retiredRecords.map((record) => record.type)).toEqual([
      "TXT",
    ]);
  });

  it("keeps a switch's state when clearing removed records races it", async () => {
    const resend = fakeProvider("resend");
    const cloudflare = fakeProvider("cloudflare");
    const resendConnection = await connection("resend", "Clear old");
    const cloudflareConnection = await connection("cloudflare", "Clear new");
    state.adapters.set(resendConnection.id, resend.adapter);
    state.adapters.set(cloudflareConnection.id, cloudflare.adapter);
    const domain = await domainOn("clear", resendConnection.id);
    // Hold the domain's switch lock so clearing and switching queue up.
    const held = gate();
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = prisma.$transaction(
      async (transaction) => {
        await transaction.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtextextended(${`domain-switch:${domain.id}`}, 0))
        `;
        locked();
        await held.promise;
      },
      { timeout: 30_000 },
    );
    await isLocked;
    const clear = clearListed(testContext(), domain.id).catch((error: unknown) => error);
    const change = changeDomainProviders(testContext(), domain.id, {
      receiving: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      sending: { provider: "resend", connectionId: resendConnection.id },
      webhookBaseUrl: null,
    }).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 200));
    held.open();
    await holder;
    await Promise.all([clear, change]);
    const old = await prisma.domainProviderSetup.findFirstOrThrow({ where: { domainId: domain.id, provider: "resend" } });
    expect((old.providerState as { keepReceiving?: boolean }).keepReceiving).toBe(true);
    // So the switch can still be finished, and the old connection can't go.
    await expect(removeProviderConnection(testContext(), resendConnection.id)).rejects.toMatchObject({ code: "CONNECTION_IN_USE" });
    await finishSwitch(testContext(), domain.id);
  });
});

describe("switching safely", () => {
  const run = crypto.randomBytes(4).toString("hex");
  async function connection(provider: string, name: string) {
    return prisma.providerConnection.create({
      data: { provider, name: `${name} ${run}`, capabilities: ["receiving", "sending", "domain_setup"] },
    });
  }
  function gate() {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
  }

  it("keeps reading a former SES sender's delivery events after the switch is finished", async () => {
    const name = `events-${run}.example.com`;
    const ses = fakeProvider("ses");
    const harness = createSesHarness(name);
    const cloudflare = fakeProvider("cloudflare");
    const resend = fakeProvider("resend");
    const sesConnection = await connection("ses", "Old SES");
    const cloudflareConnection = await connection("cloudflare", "Receiver");
    const resendConnection = await connection("resend", "New sender");
    state.adapters.set(sesConnection.id, { ...ses.adapter, noticeQueue: harness.queue, receiving: harness.receiving });
    state.adapters.set(cloudflareConnection.id, cloudflare.adapter);
    state.adapters.set(resendConnection.id, resend.adapter);
    const domain = await createDomainControl(testContext(), {
      name,
      receiving: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      sending: { provider: "ses", connectionId: sesConnection.id },
      webhookBaseUrl: null,
    });
    const account = await prisma.account.create({ data: { domainId: domain.id, emailAddress: `me@${name}` } });
    const thread = await prisma.thread.create({ data: {} });
    const message = await prisma.message.create({
      data: {
        threadId: thread.id,
        sendingAccountId: account.id,
        direction: "OUTBOUND",
        status: "READY",
        readyAt: new Date(),
        provider: "ses",
        fromAddress: account.emailAddress,
        subject: "Sent through SES",
      },
    });
    const sesMessageId = `0102${crypto.randomBytes(16).toString("hex")}-000000`;
    const sentAt = Date.now();
    const attempt = await prisma.deliveryAttempt.create({
      data: {
        messageId: message.id,
        attemptNumber: 1,
        status: "ACCEPTED",
        provider: "ses",
        connectionId: sesConnection.id,
        providerMessageId: sesMessageId,
        acceptedAt: new Date(sentAt),
        providerIdempotencyKey: `idem-${run}`,
        requestHash: "b".repeat(64),
      },
    });
    // Waiting in the queue when Finish runs.
    harness.event("Delivery", sesMessageId, new Date(sentAt + 1_000));

    await changeDomainProviders(testContext(), domain.id, {
      receiving: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      sending: { provider: "resend", connectionId: resendConnection.id },
      webhookBaseUrl: null,
    });
    await finishSwitch(testContext(), domain.id);
    const old = await prisma.domainProviderSetup.findFirstOrThrow({ where: { domainId: domain.id, provider: "ses" } });
    expect(old.sendingEnabled).toBe(false);
    expect((old.providerState as { drainUntil?: string }).drainUntil).toBeDefined();
    // Later events of the send made before.
    harness.event("Bounce", sesMessageId, new Date(sentAt + 2_000));
    harness.event("Complaint", sesMessageId, new Date(sentAt + 3_000), {
      complaint: { timestamp: new Date(sentAt + 3_000).toISOString() },
    });

    await readNoticeQueues(ctx, { domainId: domain.id });
    expect(await prisma.providerMailEvent.count({ where: { providerMessageId: sesMessageId } })).toBe(3);
    expect((await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).status).toBe("COMPLAINED");
    expect(harness.waiting()).toBe(0);
    // Its connection stays in use while it drains.
    await expect(removeProviderConnection(testContext(), sesConnection.id)).rejects.toMatchObject({ code: "CONNECTION_IN_USE" });
  });

  it("never lets a late or repeated Finish turn off the sender a newer switch chose", async () => {
    const resend = fakeProvider("resend");
    const cloudflare = fakeProvider("cloudflare");
    const resendConnection = await connection("resend", "Finish A");
    const cloudflareConnection = await connection("cloudflare", "Finish B");
    state.adapters.set(resendConnection.id, resend.adapter);
    state.adapters.set(cloudflareConnection.id, cloudflare.adapter);
    const domain = await createDomainControl(testContext(), {
      name: `finish-${run}.example.com`,
      receiving: { provider: "resend", connectionId: resendConnection.id },
      sending: { provider: "resend", connectionId: resendConnection.id },
      webhookBaseUrl: null,
    });
    const toCloudflare = {
      receiving: { provider: "resend", connectionId: resendConnection.id },
      sending: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      webhookBaseUrl: null,
    };
    const toResend = { ...toCloudflare, sending: { provider: "resend", connectionId: resendConnection.id } };
    const switchIdOf = async () => {
      const rows = await prisma.domainProviderSetup.findMany({ where: { domainId: domain.id }, select: { providerState: true } });
      return rows.map((row) => (row.providerState as { switchId?: string }).switchId).find(Boolean)!;
    };
    const resendSends = () => [...resend.domains.values()][0].sendingEnabled;
    const cloudflareSends = () => [...cloudflare.domains.values()][0].sendingEnabled;

    // 1. One Finish is at the provider: a second one, and a new switch, wait.
    await changeDomainProviders(testContext(), domain.id, toCloudflare);
    const first = await switchIdOf();
    const held = gate();
    let reached!: () => void;
    const atProvider = new Promise<void>((resolve) => (reached = resolve));
    const configure = resend.adapter.domainSetup.configureDomainCapabilities;
    resend.adapter.domainSetup.configureDomainCapabilities = async (id: string, want: Want) => {
      reached();
      await held.promise;
      return configure(id, want);
    };
    const finishing = finishProviderSwitch(testContext(), domain.id, first);
    await atProvider;
    await expect(finishProviderSwitch(testContext(), domain.id, first)).rejects.toMatchObject({ code: "DOMAIN_SWITCH_BUSY" });
    await expect(changeDomainProviders(testContext(), domain.id, toResend)).rejects.toMatchObject({
      code: "DOMAIN_SWITCH_UNFINISHED",
    });
    held.open();
    await finishing;
    resend.adapter.domainSetup.configureDomainCapabilities = configure;
    expect(resendSends()).toBe(false);
    expect(cloudflareSends()).toBe(true);

    // 2. The owner switches sending back to Resend; a late Finish of the
    // first switch must not touch either provider.
    await changeDomainProviders(testContext(), domain.id, toResend);
    const calls: string[] = [];
    for (const provider of [resend, cloudflare]) {
      const original = provider.adapter.domainSetup.configureDomainCapabilities;
      provider.adapter.domainSetup.configureDomainCapabilities = async (id: string, want: Want) => {
        calls.push(provider.adapter.provider);
        return original(id, want);
      };
    }
    await expect(finishProviderSwitch(testContext(), domain.id, first)).rejects.toMatchObject({ code: "DOMAIN_SWITCH_CHANGED" });
    expect(calls).toEqual([]);
    expect(resendSends()).toBe(true);
    const current = await prisma.domain.findUniqueOrThrow({ where: { id: domain.id } });
    expect(current.sendingConnectionId).toBe(resendConnection.id);

    // 3. The newer switch finishes with its own id; receiving never moved.
    await finishProviderSwitch(testContext(), domain.id, await switchIdOf());
    expect(resendSends()).toBe(true);
    expect(cloudflareSends()).toBe(false);
    expect([...resend.domains.values()][0].receivingEnabled).toBe(true);
  });

  it("never lets a Finish outlive its hold: a held one keeps others out however long it takes", async () => {
    const resend = fakeProvider("resend");
    const cloudflare = fakeProvider("cloudflare");
    const resendConnection = await connection("resend", "Hold A");
    const cloudflareConnection = await connection("cloudflare", "Hold B");
    state.adapters.set(resendConnection.id, resend.adapter);
    state.adapters.set(cloudflareConnection.id, cloudflare.adapter);
    const domain = await createDomainControl(testContext(), {
      name: `hold-${run}.example.com`,
      receiving: { provider: "resend", connectionId: resendConnection.id },
      sending: { provider: "resend", connectionId: resendConnection.id },
      webhookBaseUrl: null,
    });
    await changeDomainProviders(testContext(), domain.id, {
      receiving: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      sending: { provider: "resend", connectionId: resendConnection.id },
      webhookBaseUrl: null,
    });
    const rows = await prisma.domainProviderSetup.findMany({ where: { domainId: domain.id }, select: { id: true, providerState: true } });
    const switchId = rows.map((row) => (row.providerState as { switchId?: string }).switchId).find(Boolean)!;
    // A claim the earlier fix wrote, long expired, means nothing now.
    const oldRows = rows.filter((row) => (row.providerState as { switchId?: string }).switchId);
    for (const row of oldRows) {
      await prisma.$executeRaw`
        UPDATE public.domain_provider_setups
        SET provider_state = provider_state || ${JSON.stringify({ finishing: { token: "old", at: "2026-01-01T00:00:00.000Z" } })}::jsonb
        WHERE id = ${row.id}::uuid
      `;
    }
    const held = gate();
    let reached!: () => void;
    const atProvider = new Promise<void>((resolve) => (reached = resolve));
    const configure = resend.adapter.domainSetup.configureDomainCapabilities;
    resend.adapter.domainSetup.configureDomainCapabilities = async (id: string, want: Want) => {
      reached();
      await held.promise;
      return configure(id, want);
    };
    const first = finishProviderSwitch(testContext(), domain.id, switchId);
    await atProvider;
    // However long the first takes, nobody takes it over.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(finishProviderSwitch(testContext(), domain.id, switchId)).rejects.toMatchObject({ code: "DOMAIN_SWITCH_BUSY" });
    }
    held.open();
    await first;
    resend.adapter.domainSetup.configureDomainCapabilities = configure;
    expect([...resend.domains.values()][0]).toMatchObject({ receivingEnabled: false, sendingEnabled: true });
    expect([...cloudflare.domains.values()][0]).toMatchObject({ receivingEnabled: true });
    const after = await prisma.domainProviderSetup.findMany({ where: { id: { in: oldRows.map((row) => row.id) } } });
    expect(after.every((row) => !("finishing" in (row.providerState as object)))).toBe(true);
  });

  it("puts a provider back when a Finish fails partway, so receiving never stops", async () => {
    const resend = fakeProvider("resend");
    const cloudflare = fakeProvider("cloudflare");
    const resendConnection = await connection("resend", "Repair A");
    const cloudflareConnection = await connection("cloudflare", "Repair B");
    state.adapters.set(resendConnection.id, resend.adapter);
    state.adapters.set(cloudflareConnection.id, cloudflare.adapter);
    const domain = await createDomainControl(testContext(), {
      name: `repair-${run}.example.com`,
      receiving: { provider: "resend", connectionId: resendConnection.id },
      sending: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      webhookBaseUrl: null,
    });
    // Swap directions: both old setups are changed by Finish.
    await changeDomainProviders(testContext(), domain.id, {
      receiving: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      sending: { provider: "resend", connectionId: resendConnection.id },
      webhookBaseUrl: null,
    });
    const configure = cloudflare.adapter.domainSetup.configureDomainCapabilities;
    let fail = true;
    cloudflare.adapter.domainSetup.configureDomainCapabilities = async (id: string, want: Want) => {
      if (fail && !want.sendingEnabled) {
        const { MailProviderError } = await import("@/platform/email-providers/mail-provider");
        throw new MailProviderError("CLOUDFLARE_TEMPORARY", true, "TEMPORARY");
      }
      return configure(id, want);
    };
    const providers = [...new Set([resend, cloudflare])];
    const failed = await finishSwitch(testContext(), domain.id).catch((error: unknown) => error);
    expect(failed).toMatchObject({ code: "DOMAIN_PROVIDER_TEMPORARILY_UNAVAILABLE" });
    // Whichever ran first is back to what the database records: both still
    // serve both directions until the switch is finished.
    const setups = await prisma.domainProviderSetup.findMany({ where: { domainId: domain.id } });
    for (const provider of providers) {
      const row = setups.find((setup) => setup.provider === provider.adapter.provider)!;
      expect([...provider.domains.values()][0]).toMatchObject({
        receivingEnabled: row.receivingEnabled,
        sendingEnabled: row.sendingEnabled,
      });
    }
    expect([...resend.domains.values()][0].receivingEnabled).toBe(true);
    fail = false;
    await finishSwitch(testContext(), domain.id);
    expect([...resend.domains.values()][0]).toMatchObject({ receivingEnabled: false, sendingEnabled: true });
    expect([...cloudflare.domains.values()][0]).toMatchObject({ receivingEnabled: true, sendingEnabled: false });
  });

  it("finishes a switch started before switch ids existed, and still refuses another id", async () => {
    const resend = fakeProvider("resend");
    const cloudflare = fakeProvider("cloudflare");
    const resendConnection = await connection("resend", "Legacy A");
    const cloudflareConnection = await connection("cloudflare", "Legacy B");
    state.adapters.set(resendConnection.id, resend.adapter);
    state.adapters.set(cloudflareConnection.id, cloudflare.adapter);
    const domain = await createDomainControl(testContext(), {
      name: `legacy-${run}.example.com`,
      receiving: { provider: "resend", connectionId: resendConnection.id },
      sending: { provider: "resend", connectionId: resendConnection.id },
      webhookBaseUrl: null,
    });
    await changeDomainProviders(testContext(), domain.id, {
      receiving: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      sending: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      webhookBaseUrl: null,
    });
    // What an install upgraded mid-switch holds: keep flags, no id.
    await prisma.$executeRaw`
      UPDATE public.domain_provider_setups SET provider_state = provider_state - 'switchId'
      WHERE domain_id = ${domain.id}::uuid
    `;
    const view = await refreshDomainControl(testContext(), domain.id);
    expect(view.switchId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await refreshDomainControl(testContext(), domain.id)).switchId).toBe(view.switchId);
    await expect(finishProviderSwitch(testContext(), domain.id, crypto.randomUUID())).rejects.toMatchObject({
      code: "DOMAIN_SWITCH_CHANGED",
    });
    const finished = await finishProviderSwitch(testContext(), domain.id, view.switchId!);
    expect(finished.switchId).toBeNull();
    expect([...resend.domains.values()][0]).toMatchObject({ receivingEnabled: false, sendingEnabled: false });
    const old = await prisma.domainProviderSetup.findFirstOrThrow({ where: { domainId: domain.id, provider: "resend" } });
    expect((old.providerState as { drainUntil?: string }).drainUntil).toBeDefined();
  });

  it("clears only the records the owner confirmed, keeping ones a switch added meanwhile", async () => {
    const resend = fakeProvider("resend");
    const cloudflare = fakeProvider("cloudflare");
    const resendConnection = await connection("resend", "Clear A");
    const cloudflareConnection = await connection("cloudflare", "Clear B");
    state.adapters.set(resendConnection.id, resend.adapter);
    state.adapters.set(cloudflareConnection.id, cloudflare.adapter);
    const domain = await createDomainControl(testContext(), {
      name: `confirm-${run}.example.com`,
      receiving: { provider: "resend", connectionId: resendConnection.id },
      sending: { provider: "resend", connectionId: resendConnection.id },
      webhookBaseUrl: null,
    });
    await changeDomainProviders(testContext(), domain.id, {
      receiving: { provider: "resend", connectionId: resendConnection.id },
      sending: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      webhookBaseUrl: null,
    });
    const away = await finishSwitch(testContext(), domain.id);
    // What the owner is shown: Resend's DKIM.
    const shown = away.setups.flatMap((setup) => setup.retiredRecords);
    expect(shown.map((record) => record.type)).toEqual(["TXT"]);

    // Meanwhile receiving moves too, retiring Resend's MX.
    await changeDomainProviders(testContext(), domain.id, {
      receiving: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      sending: { provider: "cloudflare", connectionId: cloudflareConnection.id },
      webhookBaseUrl: null,
    });
    await finishSwitch(testContext(), domain.id);
    // The owner's earlier confirmation arrives now.
    const cleared = await clearRetiredRecords(testContext(), domain.id, shown);
    const left = cleared.setups.flatMap((setup) => setup.retiredRecords);
    expect(left.map((record) => record.type)).toEqual(["MX"]);
    // Its drain survives too.
    const old = await prisma.domainProviderSetup.findFirstOrThrow({ where: { domainId: domain.id, provider: "resend" } });
    expect((old.providerState as { drainUntil?: string }).drainUntil).toBeDefined();
  });
});

describe("strict sending through a provider with no idempotency window", () => {
  const run = crypto.randomBytes(4).toString("hex");
  let accountId = "";
  let connectionId = "";

  beforeAll(async () => {
    connectionId = (
      await prisma.providerConnection.create({
        data: { provider: "cloudflare", name: `CF ${run}`, capabilities: ["sending"] },
      })
    ).id;
    const domain = await prisma.domain.create({
      data: { name: `strict-${run}.example.com`, sendingConnectionId: connectionId, sendingEnabled: true },
    });
    accountId = (
      await prisma.account.create({ data: { domainId: domain.id, emailAddress: `me@strict-${run}.example.com` } })
    ).id;
  });

  async function attempt(status: "QUEUED" | "SENDING" = "QUEUED", startedAt: Date | null = null) {
    const thread = await prisma.thread.create({ data: {} });
    const message = await prisma.message.create({
      data: {
        threadId: thread.id,
        sendingAccountId: accountId,
        direction: "OUTBOUND",
        status: "STAGING",
        provider: "cloudflare",
        fromAddress: `me@strict-${run}.example.com`,
        subject: "Strict",
        textBody: "Hi",
      },
    });
    await prisma.messageRecipient.create({
      data: { messageId: message.id, type: "TO", address: "ada@example.net", normalizedAddress: "ada@example.net", ordinal: 0 },
    });
    await prisma.message.update({ where: { id: message.id }, data: { status: "READY", readyAt: new Date() } });
    return prisma.deliveryAttempt.create({
      data: {
        messageId: message.id,
        attemptNumber: 1,
        status,
        startedAt,
        provider: "cloudflare",
        connectionId,
        providerIdempotencyKey: `batmail-${crypto.randomUUID()}`,
        requestHash: "a".repeat(64),
      },
    });
  }

  function sending(outcomes: Array<() => Promise<{ providerMessageId: string; status?: "DELIVERED" }>>) {
    let calls = 0;
    const provider: SendingProvider = {
      provider: "cloudflare",
      idempotencyWindowMs: 0,
      send: async () => outcomes[calls++]!(),
      lookUp: async () => null,
    };
    return { provider, calls: () => calls };
  }

  function run1(id: string, provider: SendingProvider) {
    return deliverAttempt(ctx, {
      deliveryAttemptId: id,
      sending: provider,
    }).catch((error: unknown) => error);
  }

  it("retries a definite refusal as a first try, and takes the outcome from the answer", async () => {
    const queued = await attempt();
    const fake = sending([
      async () => {
        throw new ProviderSendError("RATE_LIMITED", "CLOUDFLARE_THROTTLED", true);
      },
      async () => ({ providerMessageId: `cf-${run}`, status: "DELIVERED" }),
    ]);
    expect(await run1(queued.id, fake.provider)).toMatchObject({ category: "RATE_LIMITED" });
    const between = await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: queued.id } });
    expect(between.startedAt).toBeNull();
    expect(await run1(queued.id, fake.provider)).toBeUndefined();
    expect(fake.calls()).toBe(2);
    const done = await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: queued.id } });
    expect(done).toMatchObject({ status: "DELIVERED", providerMessageId: `cf-${run}`, providerEventType: "send.response" });
  });

  it("never sends again after a try that may have reached the provider", async () => {
    // The worker died mid-send: the attempt started and never learned the outcome.
    const died = await attempt("SENDING", new Date(Date.now() - 1_000));
    const fake = sending([async () => ({ providerMessageId: "never" })]);
    expect(await run1(died.id, fake.provider)).toMatchObject({ category: "PERMANENT", code: "IDEMPOTENCY_WINDOW_EXPIRED" });
    expect(fake.calls()).toBe(0);
    expect((await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: died.id } })).status).toBe("UNKNOWN_REQUIRES_REVIEW");

    const ambiguous = await attempt();
    const unsure = sending([
      async () => {
        throw new ProviderSendError("AMBIGUOUS", "PROVIDER_OUTCOME_AMBIGUOUS");
      },
    ]);
    expect(await run1(ambiguous.id, unsure.provider)).toMatchObject({ category: "PERMANENT" });
    expect(await run1(ambiguous.id, unsure.provider)).toMatchObject({ code: "DELIVERY_ATTEMPT_ENDED" });
    expect(unsure.calls()).toBe(1);
  });
});
