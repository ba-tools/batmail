/**
 * Deliverability. Bounces and complaints reaching their send put the
 * address on the suppression list (audited, never an address
 * the send didn't go to, never a soft bounce); a new send or a forward to a
 * listed address is refused with the address named; the owner takes one
 * off. Each domain's SPF/DKIM/DMARC check is kept (with a fake DNS here).
 * Runs on the throwaway loopback Postgres of the guarded migration
 * validation; storage and the providers are in memory.
 */
import crypto from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const objects = vi.hoisted(() => new Map<string, Uint8Array>());

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `deliverability-${bucket}`,
  async putMailObject(input: { bucket: string; key: string; bytes: Uint8Array }) {
    objects.set(`${input.bucket}/${input.key}`, new Uint8Array(input.bytes));
  },
  async readMailObject(input: { bucket: string; key: string }) {
    const bytes = objects.get(`${input.bucket}/${input.key}`);
    if (!bytes) throw new Error("NoSuchKey");
    return bytes;
  },
  async deleteMailObject(input: { bucket: string; key: string }) {
    objects.delete(`${input.bucket}/${input.key}`);
  },
  async headMailObject() {
    return null;
  },
  async listMailObjects() {
    return [];
  },
}));

vi.mock("@/platform/config/web-environment", () => ({
  getWebEnvironment: () => ({ webhookBaseUrl: "https://hooks.deliverability.example" }),
}));

import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { ingestInboundEmail } from "@/modules/inbound/infrastructure/inbound-pipeline";
import { createRule, type RuleInput } from "@/modules/routing/infrastructure/routing-admin";
import { forwardMessage } from "@/modules/routing/infrastructure/forward-message";
import { UnconfiguredAttachmentScanner, type AttachmentScanner } from "@/modules/attachments/infrastructure/attachment-security";
import { OutboundCommandError, queueOutboundMessage } from "@/modules/outbound/infrastructure/queue-outbound";
import { deliverAttempt } from "@/modules/outbound/infrastructure/deliver-attempt";
import { recordDeliveryEvent } from "@/modules/outbound/infrastructure/delivery-events";
import { removeSuppression } from "@/modules/deliverability/infrastructure/suppression";
import type { RecipientOutcome } from "@/platform/email-providers/recipient-outcomes";
import {
  checkDomainAuthentication,
  readDeliverability,
} from "@/modules/domains/infrastructure/domain-authentication";
import type { DnsLookup } from "@/modules/domains/domain/auth-health";
import { scheduleDomainAuthenticationChecks } from "@/modules/maintenance/infrastructure/reconciliation-scheduler";
import { deleteDomain, describeDomainLifecycle } from "@/modules/domains/infrastructure/domain-lifecycle";
import type { DeliveryStatus } from "@/generated/prisma/enums";
import type { ReceivingProvider, SendingProvider } from "@/platform/email-providers/capabilities";
import { buildRawEmail, type MimeEmail } from "../providers/support/mime";
import { testContext, testSystemContext } from "../support/context";

const ctx = testContext();
type Fixture = {
  connectionId: string;
  domainId: string;
  domainName: string;
  hello: string;
  sales: string;
};

async function fixture(label: string): Promise<Fixture> {
  const run = crypto.randomBytes(4).toString("hex");
  const domainName = `${label}-${run}.example.com`;
  const connection = await prisma.providerConnection.create({
    data: {
      provider: "resend",
      name: `Resend ${run}`,
      capabilities: ["receiving", "sending", "domain_setup"],
      checkedAt: new Date(),
    },
  });
  const domainId = (
    await prisma.domain.create({
      data: {
        name: domainName,
        receivingConnectionId: connection.id,
        sendingConnectionId: connection.id,
        receivingEnabled: true,
        sendingEnabled: true,
        verified: true,
        verificationStatus: "VERIFIED",
      },
    })
  ).id;
  const account = async (local: string, displayName: string | null = null) =>
    (
      await prisma.account.create({
        data: { domainId, emailAddress: `${local}@${domainName}`, displayName },
      })
    ).id;
  return {
    connectionId: connection.id,
    domainId,
    domainName,
    hello: await account("hello", "Bat Labs"),
    sales: await account("sales"),
  };
}

const rawMail = new Map<string, { bytes: Uint8Array; to: string[] }>();
const acknowledged: string[] = [];

const receiving: ReceivingProvider = {
  provider: "resend",
  maxRawBytes: 40 * 1024 * 1024,
  trustedAuthServIds: [],
  async fetchRaw(notice: { providerMessageId: string }) {
    const mail = rawMail.get(notice.providerMessageId)!;
    return {
      providerMessageId: notice.providerMessageId,
      bytes: mail.bytes,
      receivedAt: new Date(),
      envelopeRecipients: mail.to,
      verdict: null,
    };
  },
  async acknowledge(notice: { providerMessageId: string }) {
    acknowledged.push(notice.providerMessageId);
  },
  async listRecent() {
    return { notices: [] };
  },
} as unknown as ReceivingProvider;

/** One email through the real pipeline, to the envelope recipients given. */
async function deliver(
  ctx: RequestContext, f: Fixture,
  to: string[],
  email: Partial<MimeEmail> = {},
  scanner: AttachmentScanner = new UnconfiguredAttachmentScanner(),
) {
  const id = `re-${crypto.randomUUID()}`;
  rawMail.set(id, {
    to,
    bytes: buildRawEmail({
      from: "Anna Lindqvist <anna@lindqvist.example>",
      to,
      subject: "Hello",
      messageId: `<${crypto.randomUUID()}@lindqvist.example>`,
      text: "Hello there.",
      ...email,
    }),
  });
  const result = await ingestInboundEmail(ctx, {
    domainId: f.domainId,
    connectionId: f.connectionId,
    provider: "resend",
    providerMessageId: id,
    providerEventId: `evt-${id}`,
    payloadHash: crypto.createHash("sha256").update(id).digest("hex"),
    source: "webhook",
    notice: { providerMessageId: id, recipients: to },
    receiving,
    scanner,
  });
  if (result.status !== "imported") throw new Error(`not imported: ${result.status}`);
  return result.messageId;
}


/** A provider that accepts every send, optionally naming bounced recipients. */
function sendingProvider(providerMessageId: string, recipientOutcomes?: RecipientOutcome[]): SendingProvider {
  return {
    provider: "resend",
    idempotencyWindowMs: 24 * 60 * 60 * 1000,
    async send() {
      return { providerMessageId, ...(recipientOutcomes ? { recipientOutcomes } : {}) };
    },
    async lookUp() {
      return null;
    },
  };
}

async function queue(ctx: RequestContext, f: Fixture, to: string[], key = crypto.randomUUID(), cc: string[] = []) {
  return queueOutboundMessage(ctx, {
    accountId: f.hello,
    to,
    cc,
    subject: "Hello",
    text: "Hello there.",
    clientIdempotencyKey: key,
  });
}

/** Queues a send and has the provider accept it; returns its provider id. */
async function sent(ctx: RequestContext, f: Fixture, to: string[], recipientOutcomes?: RecipientOutcome[], cc: string[] = []) {
  const queued = await queue(ctx, f, to, crypto.randomUUID(), cc);
  const providerMessageId = `re-${crypto.randomUUID()}`;
  await deliverAttempt(ctx, {
    deliveryAttemptId: queued.deliveryAttemptId,
    sending: sendingProvider(providerMessageId, recipientOutcomes),
  });
  return { ...queued, providerMessageId };
}

async function event(
  ctx: RequestContext, f: Fixture,
  providerMessageId: string,
  status: DeliveryStatus,
  recipients: RecipientOutcome[],
  eventId = `evt-${crypto.randomUUID()}`,
) {
  return recordDeliveryEvent(ctx, {
    domainId: f.domainId,
    provider: "resend",
    event: { providerEventId: eventId, providerMessageId, eventType: `email.${status.toLowerCase()}`, status, occurredAt: new Date(), recipients },
    payloadHash: crypto.createHash("sha256").update(eventId).digest("hex"),
  });
}

async function listed() {
  return prisma.suppressedAddress.findMany({
    orderBy: { address: "asc" },
    select: { address: true, reason: true, detailCode: true, provider: true },
  });
}

const hard = (address: string, exact = true, detail?: string): RecipientOutcome => ({
  address,
  kind: "HARD_BOUNCE",
  exact,
  ...(detail ? { detail } : {}),
});

// The suppression list is the install's one list: each test starts it empty.
beforeEach(async () => {
  await prisma.suppressedAddress.deleteMany();
});

describe("bounces, complaints and the suppression list", () => {
  it("suppresses a hard bounce, audits it without the address, and refuses the next send naming it", async () => {
    const f = await fixture("bounce");
    const first = await sent(ctx, f, ["gone@example.net"]);
    await event(ctx, f, first.providerMessageId, "BOUNCED", [hard("gone@example.net", true, "NoEmail")]);
    expect(await listed()).toEqual([{ address: "gone@example.net", reason: "BOUNCE", detailCode: "NoEmail", provider: "resend" }]);
    expect((await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: first.deliveryAttemptId } })).status).toBe("BOUNCED");
    const audit = await prisma.auditEvent.findMany({
      where: { action: "mail.suppression.add" },
      select: { reasonCode: true, safeMetadata: true, targetType: true },
    });
    expect(audit).toEqual([{ reasonCode: "BOUNCE", safeMetadata: { provider: "resend" }, targetType: "suppressed_address" }]);
    expect(JSON.stringify(audit)).not.toContain("gone@");

    const messages = await prisma.message.count();
    const refused = await queue(ctx, f, ["ok@example.net"], crypto.randomUUID(), ["Gone <GONE@example.net>"]).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(OutboundCommandError);
    expect(refused).toMatchObject({
      code: "RECIPIENT_SUPPRESSED",
      suppressed: [{ address: "gone@example.net", reason: "BOUNCE" }],
    });
    expect(await prisma.message.count()).toBe(messages);
  });

  it("still answers a retried send that was queued before the address was listed", async () => {
    const f = await fixture("replay");
    const key = crypto.randomUUID();
    const queued = await queue(ctx, f, ["later-gone@example.net"], key);
    await prisma.suppressedAddress.create({
      data: { address: "later-gone@example.net", reason: "BOUNCE" },
    });
    // The same command again: the reservation stands, nothing new is sent.
    const again = await queue(ctx, f, ["later-gone@example.net"], key);
    expect(again).toMatchObject({ messageId: queued.messageId, idempotentReplay: true });
  });

  it("acts on an event that came before its send once the send is accepted", async () => {
    const f = await fixture("early");
    const providerMessageId = `re-${crypto.randomUUID()}`;
    // The bounce arrives first: kept, nothing to match yet.
    expect(await event(ctx, f, providerMessageId, "BOUNCED", [hard("early@example.net")])).toMatchObject({ matched: false });
    expect(await listed()).toEqual([]);
    const queued = await queue(ctx, f, ["early@example.net"]);
    await deliverAttempt(ctx, {
      deliveryAttemptId: queued.deliveryAttemptId,
      sending: sendingProvider(providerMessageId),
    });
    expect(await listed()).toMatchObject([{ address: "early@example.net", reason: "BOUNCE" }]);
    expect((await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: queued.deliveryAttemptId } })).status).toBe("BOUNCED");
  });

  it("suppresses an unnamed recipient only when the email had one", async () => {
    const f = await fixture("inexact");
    const several = await sent(ctx, f, ["ada@example.net", "bob@example.net"]);
    await event(ctx, f, several.providerMessageId, "BOUNCED", [hard("ada@example.net", false), hard("bob@example.net", false)]);
    expect(await listed()).toEqual([]);
    const one = await sent(ctx, f, ["carol@example.net"]);
    await event(ctx, f, one.providerMessageId, "BOUNCED", [hard("carol@example.net", false)]);
    expect(await listed()).toMatchObject([{ address: "carol@example.net" }]);
  });

  it("never suppresses a soft bounce, or an address the send didn't go to", async () => {
    const f = await fixture("soft");
    const send = await sent(ctx, f, ["full@example.net"]);
    await event(ctx, f, send.providerMessageId, "BOUNCED", [
      { address: "full@example.net", kind: "SOFT_BOUNCE", exact: true, detail: "MailboxFull" },
      { address: "full@example.net", kind: "UNDETERMINED_BOUNCE", exact: true },
      hard("victim@example.net"),
    ]);
    expect(await listed()).toEqual([]);
  });

  it("suppresses a complaint once, however often the signed event is replayed", async () => {
    const f = await fixture("complaint");
    const send = await sent(ctx, f, ["angry@example.net"]);
    const complaint: RecipientOutcome[] = [{ address: "angry@example.net", kind: "COMPLAINT", exact: true, detail: "abuse" }];
    const eventId = `evt-${crypto.randomUUID()}`;
    await event(ctx, f, send.providerMessageId, "COMPLAINED", complaint, eventId);
    expect(await event(ctx, f, send.providerMessageId, "COMPLAINED", complaint, eventId)).toMatchObject({ duplicate: true });
    // A later bounce for the same address doesn't change why it is listed.
    await event(ctx, f, send.providerMessageId, "BOUNCED", [hard("angry@example.net")]);
    expect(await listed()).toEqual([{ address: "angry@example.net", reason: "COMPLAINT", detailCode: "abuse", provider: "resend" }]);
    const entry = await prisma.suppressedAddress.findFirstOrThrow({ where: { address: "angry@example.net" } });
    expect(await prisma.auditEvent.count({ where: { action: "mail.suppression.add", targetId: entry.id } })).toBe(1);
  });

  it("suppresses what the provider's own answer names (Cloudflare)", async () => {
    const f = await fixture("answer");
    await sent(ctx, f, ["ok@example.net", "blocked@example.net"], [hard("blocked@example.net", true, "Suppressed")]);
    expect(await listed()).toEqual([{ address: "blocked@example.net", reason: "BOUNCE", detailCode: "Suppressed", provider: "resend" }]);
  });

  it("lets the owner take an address off the list, audited, and send to it again", async () => {
    const f = await fixture("remove");
    const send = await sent(ctx, f, ["back@example.net"]);
    await event(ctx, f, send.providerMessageId, "BOUNCED", [hard("back@example.net")]);
    const entry = await prisma.suppressedAddress.findFirstOrThrow({ where: { address: "back@example.net" } });
    expect(await removeSuppression(testContext(), entry.id)).toEqual({ removed: true });
    expect(await listed()).toEqual([]);
    expect(
      await prisma.auditEvent.count({ where: { action: "mail.suppression.remove", targetId: entry.id } }),
    ).toBe(1);
    await expect(removeSuppression(testContext(), entry.id)).rejects.toMatchObject({ code: "SUPPRESSION_NOT_FOUND" });
    await expect(queue(ctx, f, ["back@example.net"])).resolves.toMatchObject({ idempotentReplay: false });
  });

  it("skips a forward to a listed address, and says so in the audit", async () => {
    const f = await fixture("forward");
    await createRule(testContext(), f.domainId, {
      enabled: true,
      matchRecipient: "hello",
      matchFrom: null,
      matchSubject: null,
      action: "FORWARD",
      accountId: f.hello,
      forwardTo: "old-me@elsewhere.example",
      label: null,
      skipInbox: false,
    } satisfies RuleInput);
    const rule = await prisma.routingRule.findFirstOrThrow({ where: { domainId: f.domainId } });
    await prisma.suppressedAddress.create({
      data: { address: "old-me@elsewhere.example", reason: "BOUNCE" },
    });
    const messageId = await deliver(ctx, f, [`hello@${f.domainName}`]);
    const result = await forwardMessage(ctx, { messageId, ruleId: rule.id });
    expect(result).toEqual({ status: "skipped", reason: "SUPPRESSED" });
    expect(
      await prisma.auditEvent.findFirst({
        where: { action: "mail.forward.skip", targetId: messageId },
        select: { reasonCode: true },
      }),
    ).toEqual({ reasonCode: "SUPPRESSED" });
    // The received mail itself is kept, as always.
    expect(await prisma.mailboxItem.count({ where: { messageId, accountId: f.hello, folder: "INBOX" } })).toBe(1);
  });
});

/** A fake DNS answering from a table; anything else doesn't exist. */
function fakeDns(txt: Record<string, string[]>): DnsLookup {
  return {
    async txt(name) {
      return { ok: true, values: txt[name] ?? [] };
    },
    async cname() {
      return { ok: true, values: [] };
    },
  };
}

describe("each domain's SPF, DKIM and DMARC", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture("auth");
    const setup = await prisma.domainProviderSetup.create({
      data: {
        domainId: f.domainId,
        connectionId: f.connectionId,
        provider: "resend",
        sendingEnabled: true,
        receivingEnabled: true,
      },
    });
    const record = (name: string, type: string, value: string) => ({
      domainId: f.domainId,
      setupId: setup.id,
      providerRecord: type === "MX" ? "MX" : name.includes("_domainkey") ? "DKIM" : "SPF",
      name,
      type,
      value,
      status: "VERIFIED" as const,
      checkedAt: new Date(),
    });
    await prisma.domainDnsRecord.createMany({
      data: [
        record("send", "MX", "feedback-smtp.eu-west-1.amazonses.com"),
        record("send", "TXT", "v=spf1 include:amazonses.com ~all"),
        record("resend._domainkey", "TXT", "p=KEY123"),
      ],
    });
  });

  it("checks against the sending provider's records and keeps the latest result", async () => {
    const zone = {
      [`send.${f.domainName}`]: ["v=spf1 include:amazonses.com ~all"],
      "amazonses.com": ["v=spf1 ip4:199.255.192.0/22 -all"],
      [`resend._domainkey.${f.domainName}`]: ["p=KEY123"],
    };
    const first = await checkDomainAuthentication(ctx, f.domainId, fakeDns(zone), new Date("2026-12-07T09:00:00Z"));
    expect(first).toMatchObject({ name: f.domainName, sends: true, check: { spf: "GOOD", dkim: "GOOD", dmarc: "PROBLEM" } });

    await checkDomainAuthentication(
      ctx,
      f.domainId,
      fakeDns({ ...zone, [`_dmarc.${f.domainName}`]: ["v=DMARC1; p=reject; rua=mailto:r@x.example"] }),
      new Date("2026-12-07T10:00:00Z"),
    );
    expect(await prisma.domainAuthCheck.count({ where: { domainId: f.domainId } })).toBe(1);
    const page = await readDeliverability(ctx);
    // The other tests' domains are listed too; this one's check is the latest.
    expect(page.domains.filter((domain) => domain.domainId === f.domainId)).toEqual([
      expect.objectContaining({
        domainId: f.domainId,
        check: expect.objectContaining({ spf: "GOOD", dkim: "GOOD", dmarc: "GOOD", checkedAt: "2026-12-07T10:00:00.000Z" }),
      }),
    ]);
    expect(page.suppressions).toEqual([]);
  });

  it("checks only active domains", async () => {
    const other = await fixture("auth-other");
    await prisma.domain.update({ where: { id: other.domainId }, data: { lifecycle: "ARCHIVED", archivedAt: new Date() } });
    await expect(checkDomainAuthentication(ctx, other.domainId, fakeDns({}))).rejects.toMatchObject({
      code: "DOMAIN_NOT_FOUND",
    });
  });

  it("goes with a deleted domain; the suppression list stays", async () => {
    const g = await fixture("auth-removal");
    await checkDomainAuthentication(ctx, g.domainId, fakeDns({}));
    await prisma.suppressedAddress.create({ data: { address: "gone@example.net", reason: "BOUNCE" } });
    const plan = await describeDomainLifecycle(testContext(), g.domainId);
    await deleteDomain(testContext(), g.domainId, { confirmName: g.domainName, cleanup: [], planHash: plan.planHash });
    expect(await prisma.domainAuthCheck.count({ where: { domainId: g.domainId } })).toBe(0);
    expect(await prisma.suppressedAddress.count()).toBe(1);
  });

  it("schedules each active domain's check once a day", async () => {
    const now = new Date("2026-12-08T03:00:00Z");
    await scheduleDomainAuthenticationChecks(testSystemContext(), now);
    await scheduleDomainAuthenticationChecks(testSystemContext(), new Date(now.getTime() + 60_000));
    expect(
      await prisma.job.count({
        where: { type: "domains.check_authentication", payload: { path: ["domainId"], equals: f.domainId } },
      }),
    ).toBe(1);
  });
});
