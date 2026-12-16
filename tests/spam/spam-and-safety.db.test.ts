/**
 * Spam and attachment safety. Mail arriving through the real inbound
 * pipeline is scored per address and lands in Spam when it should; Spam and
 * Not spam teach that address; contacts leave spam out (and count named
 * senders); risky files are flagged and, with no scanner configured,
 * everything else downloads. Runs on the throwaway loopback Postgres
 * of the guarded migration validation; storage and the provider are in
 * memory.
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

const objects = vi.hoisted(() => new Map<string, Uint8Array>());

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `spam-${bucket}`,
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
  getWebEnvironment: () => ({ webhookBaseUrl: "https://hooks.spam.example" }),
}));

// Notifications are on, so the only thing keeping Spam quiet is the folder.
vi.mock("@/platform/config/push-environment", () => ({
  getPushEnvironment: () => ({ publicKey: "public", privateKey: "private", subject: "mailto:owner@example.com" }),
}));

import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { ingestInboundEmail } from "@/modules/inbound/infrastructure/inbound-pipeline";
import { bulkMailboxAction, listMailbox } from "@/modules/mailbox/infrastructure/mailbox-service";
import { createRule, type RuleInput } from "@/modules/routing/infrastructure/routing-admin";
import { findDownloadableAttachment } from "@/modules/attachments/infrastructure/attachment-download";
import { assessUncheckedAttachments } from "@/modules/attachments/infrastructure/attachment-risk-sweep";
import {
  ClamdAttachmentScanner,
  UnconfiguredAttachmentScanner,
  type AttachmentScanner,
} from "@/modules/attachments/infrastructure/attachment-security";
import { getMailboxMessage } from "@/modules/mailbox/infrastructure/mailbox-service";
import { trustSenderOfMessage } from "@/modules/privacy/infrastructure/trusted-senders";
import { sendNewMailToDevice } from "@/modules/notifications/infrastructure/push-notifier";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { deleteDomain, describeDomainLifecycle } from "@/modules/domains/infrastructure/domain-lifecycle";
import type { ReceivingProvider } from "@/platform/email-providers/capabilities";
import { buildRawEmail, type MimeEmail } from "../providers/support/mime";
import { testContext } from "../support/context";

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

async function copies(messageId: string) {
  return prisma.mailboxItem.findMany({
    where: { messageId },
    orderBy: { accountId: "asc" },
    select: { accountId: true, folder: true, spamScore: true, spamReasons: true, spamVerdict: true },
  });
}

async function copyIn(messageId: string, accountId: string) {
  return prisma.mailboxItem.findFirstOrThrow({
    where: { messageId, accountId },
    select: { folder: true, previousFolder: true, spamScore: true, spamReasons: true, spamVerdict: true },
  });
}

async function mark(ctx: RequestContext, f: Fixture, messageId: string, accountId: string, action: "spam" | "notSpam" | "undoSpam") {
  return bulkMailboxAction(ctx, {
    targets: [{ messageId, accountId }],
    action,
  });
}

async function reputation(ctx: RequestContext, f: Fixture, accountId: string) {
  const rows = await prisma.senderReputation.findMany({
    where: { accountId },
    orderBy: [{ kind: "asc" }, { value: "asc" }],
    select: { kind: true, value: true, spamCount: true, hamCount: true },
  });
  return rows;
}

async function contact(ctx: RequestContext, f: Fixture, accountId: string, address: string) {
  return prisma.contact.findFirst({
    where: { accountId, normalizedAddress: address },
    select: { displayName: true, receivedCount: true },
  });
}

/** A PayPal phish, shaped like the real ones. */
const PHISH: Partial<MimeEmail> = {
  from: "PayPal <service@paypa1-secure-center.example>",
  subject: "Your account has been limited",
  text: "Dear Customer, your account has been limited. Confirm your identity within 24 hours.",
  html: '<p>Dear Customer, your account has been limited.</p><p><a href="http://paypa1-secure-center.example/login.php">https://www.paypal.com/signin</a></p>',
};

describe("spam", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture("spam");
  });

  it("lands a phishing mail in Spam with its reasons, and ordinary mail in the Inbox", async () => {
    const phish = await deliver(ctx, f, [`hello@${f.domainName}`], PHISH);
    const [copy] = await copies(phish);
    expect(copy).toMatchObject({ folder: "SPAM", spamVerdict: null });
    expect(copy.spamScore).toBeGreaterThanOrEqual(5);
    expect(copy.spamReasons).toEqual(
      expect.arrayContaining(["BRAND_IMPERSONATION", "DECEPTIVE_LINK", "CREDENTIAL_LURE", "URGENCY"]),
    );
    const ordinary = await deliver(ctx, f, [`hello@${f.domainName}`]);
    expect((await copies(ordinary))[0]).toMatchObject({ folder: "INBOX", spamScore: 0, spamReasons: [] });
  });

  it("keeps Spam out of the usual views, and finds it when asked", async () => {
    const phish = await deliver(ctx, f, [`hello@${f.domainName}`], { ...PHISH, subject: "Your account has been limited zebrafish" });
    const ids = async (input: Partial<Parameters<typeof listMailbox>[1]>) =>
      (await listMailbox(ctx, { limit: 50, ...input })).data.map((item) => item.id);
    expect(await ids({})).not.toContain(phish);
    expect(await ids({ folder: "INBOX" })).not.toContain(phish);
    expect(await ids({ search: "zebrafish" })).not.toContain(phish);
    expect(await ids({ folder: "SPAM" })).toContain(phish);
    expect(await ids({ search: "zebrafish in:spam" })).toContain(phish);
    expect(await ids({ search: "zebrafish in:anywhere" })).toContain(phish);
  });

  it("scores each address with what it knows: one address's marks don't move another's copy", async () => {
    await prisma.senderReputation.create({
      data: { accountId: f.sales, kind: "ADDRESS", value: "anna@lindqvist.example", spamCount: 1 },
    });
    const both = await deliver(ctx, f, [`hello@${f.domainName}`, `sales@${f.domainName}`]);
    expect(await copyIn(both, f.sales)).toMatchObject({ folder: "SPAM", spamReasons: ["SENDER_MARKED_SPAM"] });
    expect(await copyIn(both, f.hello)).toMatchObject({ folder: "INBOX" });
  });

  it("learns from Spam and Not spam, moving a changed mark rather than adding one", async () => {
    const sender = "Daily Deals <news@deal-blast.example>";
    const first = await deliver(ctx, f, [`hello@${f.domainName}`], { from: sender, subject: "Today's picks" });
    expect((await copyIn(first, f.hello)).folder).toBe("INBOX");

    expect(await mark(ctx, f, first, f.hello, "spam")).toBe(1);
    expect(await copyIn(first, f.hello)).toMatchObject({ folder: "SPAM", previousFolder: "INBOX", spamVerdict: "SPAM" });
    expect(await reputation(ctx, f, f.hello)).toEqual([
      { kind: "ADDRESS", value: "news@deal-blast.example", spamCount: 1, hamCount: 0 },
      { kind: "DOMAIN", value: "deal-blast.example", spamCount: 1, hamCount: 0 },
    ]);
    // Marking it again changes nothing: it is already in Spam.
    expect(await mark(ctx, f, first, f.hello, "spam")).toBe(0);

    const second = await deliver(ctx, f, [`hello@${f.domainName}`], { from: sender, subject: "More picks" });
    expect(await copyIn(second, f.hello)).toMatchObject({ folder: "SPAM", spamReasons: expect.arrayContaining(["SENDER_MARKED_SPAM"]) });

    // Not spam on the first: its Spam mark becomes a Not spam mark.
    expect(await mark(ctx, f, first, f.hello, "notSpam")).toBe(1);
    expect(await copyIn(first, f.hello)).toMatchObject({ folder: "INBOX", spamVerdict: "HAM" });
    expect(await reputation(ctx, f, f.hello)).toEqual([
      { kind: "ADDRESS", value: "news@deal-blast.example", spamCount: 0, hamCount: 1 },
      { kind: "DOMAIN", value: "deal-blast.example", spamCount: 0, hamCount: 1 },
    ]);
    // Not spam on the second too: the scorer's own call is no mark to move.
    expect(await mark(ctx, f, second, f.hello, "notSpam")).toBe(1);
    expect((await reputation(ctx, f, f.hello))[0]).toMatchObject({ spamCount: 0, hamCount: 2 });

    const third = await deliver(ctx, f, [`hello@${f.domainName}`], { from: sender, subject: "Weekend picks" });
    expect(await copyIn(third, f.hello)).toMatchObject({ folder: "INBOX", spamReasons: expect.arrayContaining(["SENDER_MARKED_NOT_SPAM"]) });
  });

  it("takes back a Spam mark just made, exactly", async () => {
    const sender = "Ola <ola@undo.example>";
    const archived = await deliver(ctx, f, [`hello@${f.domainName}`], { from: sender });
    await bulkMailboxAction(ctx, {
      targets: [{ messageId: archived, accountId: f.hello }],
      action: "archive",
    });
    expect(await mark(ctx, f, archived, f.hello, "spam")).toBe(1);
    expect(await mark(ctx, f, archived, f.hello, "undoSpam")).toBe(1);
    expect(await copyIn(archived, f.hello)).toMatchObject({ folder: "ARCHIVE", previousFolder: null, spamVerdict: null });
    expect((await reputation(ctx, f, f.hello)).filter((row) => row.value.includes("undo.example"))).toEqual([
      { kind: "ADDRESS", value: "ola@undo.example", spamCount: 0, hamCount: 0 },
      { kind: "DOMAIN", value: "undo.example", spamCount: 0, hamCount: 0 },
    ]);
    // Undo only takes back the owner's own mark, never the scorer's.
    const phish = await deliver(ctx, f, [`hello@${f.domainName}`], PHISH);
    expect(await mark(ctx, f, phish, f.hello, "undoSpam")).toBe(0);
  });

  it("marks only received mail as spam", async () => {
    const sent = await prisma.message.create({
      data: {
        threadId: (await prisma.thread.create({ data: {} })).id,
        direction: "OUTBOUND",
        status: "READY",
        readyAt: new Date(),
        fromAddress: `hello@${f.domainName}`,
        subject: "Sent one",
      },
    });
    await prisma.mailboxItem.create({
      data: { messageId: sent.id, accountId: f.hello, folder: "INBOX" },
    });
    expect(await mark(ctx, f, sent.id, f.hello, "spam")).toBe(0);
  });

  it("doesn't forward what lands in Spam, and says so in the audit", async () => {
    const g = await fixture("forward");
    await createRule(testContext(), g.domainId, {
      enabled: true,
      matchRecipient: "hello",
      matchFrom: null,
      matchSubject: null,
      action: "FORWARD",
      accountId: g.hello,
      forwardTo: "me@elsewhere.example",
      label: null,
      skipInbox: false,
    } satisfies RuleInput);
    const phish = await deliver(ctx, g, [`hello@${g.domainName}`], PHISH);
    expect((await copies(phish))[0].folder).toBe("SPAM");
    expect(await prisma.job.count({ where: { type: "mail.forward_message" } })).toBe(0);
    expect(
      await prisma.auditEvent.findFirst({
        where: { action: "mail.forward.skip", targetId: phish },
        select: { reasonCode: true },
      }),
    ).toEqual({ reasonCode: "SPAM" });
    const ordinary = await deliver(ctx, g, [`hello@${g.domainName}`]);
    expect(
      await prisma.job.count({ where: { type: "mail.forward_message", payload: { path: ["messageId"], equals: ordinary } } }),
    ).toBe(1);
  });

  it("goes with a deleted domain", async () => {
    const g = await fixture("removal");
    const message = await deliver(ctx, g, [`hello@${g.domainName}`], { from: "Sam <sam@gone.example>" });
    await mark(ctx, g, message, g.hello, "spam");
    const own = { where: { accountId: { in: [g.hello, g.sales] } } };
    expect(await prisma.senderReputation.count(own)).toBe(2);
    const plan = await describeDomainLifecycle(testContext(), g.domainId);
    await deleteDomain(testContext(), g.domainId, { confirmName: g.domainName, cleanup: [], planHash: plan.planHash });
    expect(await prisma.senderReputation.count(own)).toBe(0);
  });
});

describe("Spam stays quiet", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture("quiet");
  });

  it("is never announced on a device, while Inbox mail is", async () => {
    const vaultItemId = await prisma.$transaction((transaction) =>
      createVaultItem(transaction, ctx, {
        purpose: "PUSH_SUBSCRIPTION",
        plaintext: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/example", keys: { p256dh: "p", auth: "a" } }),
      }),
    );
    const device = await prisma.pushDevice.create({
      data: { name: "Phone", endpointHash: "b".repeat(64), subscriptionVaultItemId: vaultItemId },
    });
    const sent: string[] = [];
    const sender = {
      sendNotification: async (_subscription: unknown, payload: string | Buffer | null | undefined) => {
        sent.push(String(payload));
        return { statusCode: 201, body: "", headers: {} };
      },
    } as unknown as Parameters<typeof sendNewMailToDevice>[1]["sender"];
    const phish = await deliver(ctx, f, [`hello@${f.domainName}`], PHISH);
    expect((await copies(phish))[0].folder).toBe("SPAM");
    await expect(sendNewMailToDevice(ctx, { deviceId: device.id, messageId: phish, sender })).resolves.toEqual({
      sent: false,
      reason: "not_in_inbox",
    });
    const ordinary = await deliver(ctx, f, [`hello@${f.domainName}`]);
    await expect(sendNewMailToDevice(ctx, { deviceId: device.id, messageId: ordinary, sender })).resolves.toMatchObject({
      sent: true,
    });
    expect(sent).toHaveLength(1);
  });

  it("never loads remote content by itself, even from a sender the owner trusts", async () => {
    const html = '<p>Hello</p><img src="https://tracker.example.net/pixel.png" alt="">';
    const trusted = await deliver(ctx, f, [`hello@${f.domainName}`], { html });
    await trustSenderOfMessage(ctx, { messageId: trusted, accountId: f.hello });
    const inbox = await getMailboxMessage(ctx, { messageId: trusted, accountId: f.hello, markRead: false });
    expect(inbox).toMatchObject({ remoteContentBlocked: false, senderTrusted: true });

    // The same trusted sender's mail, reported as spam.
    const later = await deliver(ctx, f, [`hello@${f.domainName}`], { html });
    await mark(ctx, f, later, f.hello, "spam");
    const spam = await getMailboxMessage(ctx, { messageId: later, accountId: f.hello, markRead: false });
    expect(spam).toMatchObject({ remoteContentBlocked: true, senderTrusted: true });
    expect(JSON.stringify(spam)).not.toContain("https://tracker.example.net/pixel.png");
  });
});

describe("contacts leave spam out, and count named senders", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture("contacts");
  });

  it("counts a sender with a name, as received mail stores it", async () => {
    await deliver(ctx, f, [`hello@${f.domainName}`], { from: "Anna Lindqvist <Anna@Lindqvist.example>" });
    await deliver(ctx, f, [`hello@${f.domainName}`], { from: '"Lindqvist, Anna" <anna@lindqvist.example>' });
    expect(await contact(ctx, f, f.hello, "anna@lindqvist.example")).toEqual({
      displayName: "Lindqvist, Anna",
      receivedCount: 2,
    });
  });

  it("doesn't count spam, and counts it once when the owner says Not spam", async () => {
    const phish = await deliver(ctx, f, [`hello@${f.domainName}`], PHISH);
    expect(await contact(ctx, f, f.hello, "service@paypa1-secure-center.example")).toBeNull();
    await mark(ctx, f, phish, f.hello, "notSpam");
    expect(await contact(ctx, f, f.hello, "service@paypa1-secure-center.example")).toMatchObject({ receivedCount: 1 });
    // Back to Spam and out again: still counted once.
    await mark(ctx, f, phish, f.hello, "spam");
    await mark(ctx, f, phish, f.hello, "notSpam");
    expect(await contact(ctx, f, f.hello, "service@paypa1-secure-center.example")).toMatchObject({ receivedCount: 1 });
  });
});

describe("attachment safety", () => {
  let f: Fixture;
  const program = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, ...new Array(60).fill(0)]);
  beforeAll(async () => {
    f = await fixture("files");
  });

  async function files(messageId: string) {
    return prisma.messageAttachment.findMany({
      where: { messageId },
      orderBy: { partOrdinal: "asc" },
      select: { id: true, filename: true, scanStatus: true, riskReasons: true, riskCheckedAt: true },
    });
  }

  it("with no scanner, records files as not scanned and lets the ordinary ones download", async () => {
    const message = await deliver(ctx, f, [`hello@${f.domainName}`], {
      attachments: [
        { filename: "notes.txt", contentType: "text/plain", bytes: new TextEncoder().encode("Agenda for Monday") },
        { filename: "invoice.pdf.exe", contentType: "application/octet-stream", bytes: program },
      ],
    });
    const [notes, exe] = await files(message);
    expect(notes).toMatchObject({ scanStatus: "UNSCANNED", riskReasons: [] });
    expect(notes.riskCheckedAt).not.toBeNull();
    expect(exe).toMatchObject({ scanStatus: "UNSCANNED", riskReasons: ["EXECUTABLE", "DOUBLE_EXTENSION"] });
    expect(await findDownloadableAttachment(ctx, notes.id)).toMatchObject({ risks: [] });
    expect(await findDownloadableAttachment(ctx, exe.id)).toMatchObject({
      risks: ["EXECUTABLE", "DOUBLE_EXTENSION"],
    });
  });

  it("flags a program by its bytes whatever it is called, alongside a scanner", async () => {
    const clean: AttachmentScanner = { scan: async () => ({ status: "CLEAN", detailCode: null }) };
    const message = await deliver(
      ctx, f,
      [`hello@${f.domainName}`],
      { attachments: [{ filename: "holiday.jpg", contentType: "image/jpeg", bytes: program }] },
      clean,
    );
    const [photo] = await files(message);
    expect(photo).toMatchObject({ scanStatus: "CLEAN", riskReasons: ["EXECUTABLE"] });
  });

  it("never lets an infected file download, or a configured scanner's failure", async () => {
    const infected: AttachmentScanner = { scan: async () => ({ status: "INFECTED", detailCode: "MALWARE_DETECTED" }) };
    const failing: AttachmentScanner = { scan: async () => ({ status: "ERROR", detailCode: "SCANNER_UNAVAILABLE" }) };
    for (const scanner of [infected, failing]) {
      const message = await deliver(
        ctx, f,
        [`hello@${f.domainName}`],
        { attachments: [{ filename: "report.pdf", contentType: "application/pdf", bytes: new TextEncoder().encode("%PDF-1.7") }] },
        scanner,
      );
      const [report] = await files(message);
      expect(await findDownloadableAttachment(ctx, report.id)).toBeNull();
    }
  });

  it("looks later, in the worker, at files received before they were checked", async () => {
    const message = await deliver(ctx, f, [`hello@${f.domainName}`], {
      attachments: [{ filename: "update.bin", contentType: "application/octet-stream", bytes: program }],
    });
    const [file] = await files(message);
    // As a file received before files were checked: not yet looked at.
    await prisma.messageAttachment.update({ where: { id: file.id }, data: { riskReasons: [], riskCheckedAt: null } });
    expect(await findDownloadableAttachment(ctx, file.id)).toMatchObject({ risks: [] });
    const swept = await assessUncheckedAttachments(ctx, { limit: 100 });
    expect(swept.checked).toBeGreaterThanOrEqual(1);
    expect((await files(message))[0]).toMatchObject({ riskReasons: ["EXECUTABLE"] });
    expect(await findDownloadableAttachment(ctx, file.id)).toMatchObject({ risks: ["EXECUTABLE"] });
    // Run again: nothing left to do.
    expect((await assessUncheckedAttachments(ctx, { limit: 100 })).checked).toBe(0);
  });

  // With a real clamd (the Compose `clamav` profile), given as host:port.
  const clamd = process.env.BATMAIL_TEST_CLAMD?.trim() ?? "";
  it.skipIf(!clamd.includes(":"))("blocks the anti-malware test file a real clamd flags", async () => {
    const at = clamd.lastIndexOf(":");
    const scanner = new ClamdAttachmentScanner({ host: clamd.slice(0, at), port: Number(clamd.slice(at + 1)) });
    // Put together at run time, so this file never looks like it to a scanner.
    const testFile = new TextEncoder().encode(
      ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR", "-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"].join(""),
    );
    const message = await deliver(
      ctx, f,
      [`hello@${f.domainName}`],
      {
        attachments: [
          { filename: "notes.txt", contentType: "text/plain", bytes: new TextEncoder().encode("Agenda for Monday") },
          { filename: "test.com", contentType: "application/octet-stream", bytes: testFile },
        ],
      },
      scanner,
    );
    const [notes, flagged] = await files(message);
    expect(notes.scanStatus).toBe("CLEAN");
    expect(flagged.scanStatus).toBe("INFECTED");
    expect(await findDownloadableAttachment(ctx, flagged.id)).toBeNull();
    expect(await findDownloadableAttachment(ctx, notes.id)).toMatchObject({ risks: [] });
  });
});
