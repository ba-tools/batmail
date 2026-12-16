/**
 * Writing. A draft's HTML is sanitized and its plain text derived on
 * the server; the sending address's signature is frozen in when it is
 * queued; contacts for autocomplete are counted by the database as mail
 * lands, and suggested only from addresses in use. Runs on the throwaway
 * loopback Postgres of the guarded migration validation; storage and the
 * provider are in memory.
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

const stored = vi.hoisted(() => new Map<string, string>());

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `writing-${bucket}`,
  async putMailObject(input: { key: string; bytes: Uint8Array }) {
    stored.set(input.key, new TextDecoder().decode(input.bytes));
  },
  async readMailObject() {
    throw new Error("NoSuchKey");
  },
  async deleteMailObject() {},
  async headMailObject() {
    return null;
  },
  async listMailObjects() {
    return [];
  },
}));

vi.mock("@/platform/config/web-environment", () => ({
  getWebEnvironment: () => ({ webhookBaseUrl: "https://hooks.writing.example" }),
}));

import { prisma } from "@/platform/db/prisma";
import { createDraft, queueDraft, saveDraft } from "@/modules/drafts/infrastructure/draft-service";
import { suggestContacts } from "@/modules/contacts/infrastructure/contact-suggestions";
import { storedSignature, updateManagedAddress } from "@/modules/addresses/infrastructure/managed-addresses";
import {
  archiveDomain,
  deleteDomain,
  describeDomainLifecycle,
} from "@/modules/domains/infrastructure/domain-lifecycle";
import { testContext } from "../support/context";

const ctx = testContext();

type Fixture = { domainId: string; domainName: string; hello: string; billing: string };

async function fixtureFor(label: string): Promise<Fixture> {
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
  const hello = (
    await prisma.account.create({ data: { domainId, emailAddress: `hello@${domainName}` } })
  ).id;
  const billing = (
    await prisma.account.create({ data: { domainId, emailAddress: `billing@${domainName}` } })
  ).id;
  return { domainId, domainName, hello, billing };
}

/** A received email landing in each mailbox named, as the pipeline commits it. */
async function receive(accounts: string[], from: string, fromName: string | null, at = new Date()) {
  const thread = await prisma.thread.create({ data: {} });
  const message = await prisma.message.create({
    data: {
      threadId: thread.id,
      direction: "INBOUND",
      status: "READY",
      readyAt: at,
      provider: "resend",
      providerMessageId: `re-${crypto.randomUUID()}`,
      providerTimestamp: at,
      rfcMessageId: `<${crypto.randomUUID()}@example.net>`,
      fromAddress: from,
      fromName,
      subject: "Hello",
      textBody: "Hi",
    },
  });
  await prisma.mailboxItem.createMany({
    data: accounts.map((accountId) => ({
      messageId: message.id,
      accountId,
      folder: "INBOX" as const,
    })),
  });
  return message.id;
}

/** A sent email's copy in the sender's Sent folder. */
async function sent(fixture: Fixture, accountId: string, to: Array<{ address: string; name?: string; type?: "TO" | "CC" | "BCC" | "REPLY_TO" }>) {
  const thread = await prisma.thread.create({ data: {} });
  const message = await prisma.message.create({
    data: {
      threadId: thread.id,
      sendingAccountId: accountId,
      direction: "OUTBOUND",
      status: "STAGING",
      provider: "resend",
      fromAddress: `hello@${fixture.domainName}`,
      subject: "Out",
      textBody: "Out",
      rfcMessageId: `<${crypto.randomUUID()}@${fixture.domainName}>`,
    },
  });
  await prisma.messageRecipient.createMany({
    data: to.map((recipient, ordinal) => ({
      messageId: message.id,
      type: recipient.type ?? "TO",
      address: recipient.address,
      normalizedAddress: recipient.address.toLowerCase(),
      displayName: recipient.name ?? null,
      ordinal,
    })),
  });
  await prisma.$transaction(async (transaction) => {
    await transaction.message.update({ where: { id: message.id }, data: { status: "READY", readyAt: new Date() } });
    await transaction.mailboxItem.createMany({
      data: [{ messageId: message.id, accountId, folder: "SENT", isRead: true }],
    });
  });
  return message.id;
}

async function contactsOf(accountId: string) {
  return prisma.contact.findMany({
    where: { accountId },
    orderBy: { normalizedAddress: "asc" },
    select: { normalizedAddress: true, address: true, displayName: true, sentCount: true, receivedCount: true },
  });
}

describe("writing: the body and the signature", () => {
  let fixture: Fixture;

  beforeAll(async () => {
    fixture = await fixtureFor("compose");
  });

  async function draftWith(html: string, accountId = fixture.hello) {
    const draft = await createDraft(ctx, { accountId, clientIdempotencyKey: crypto.randomUUID() });
    return saveDraft(ctx, {
      draftId: draft.id,
      expectedRevision: draft.revision,
      accountId,
      subject: "Plans",
      // What a browser claims the text is never counts.
      text: "a lie",
      html,
      recipients: [{ type: "TO", address: "ada@lovelace.example" }],
    });
  }

  it("stores only the editor's formatting and derives the plain text itself", async () => {
    const saved = await draftWith(
      '<p onclick="x()">Hi <strong>Anna</strong><script>alert(1)</script><img src="https://t.example/p.gif"></p>' +
        '<ul><li>one</li></ul><p><a href="javascript:alert(1)">bad</a> <a href="https://bat.example/doc">doc</a></p>',
    );
    expect(saved.htmlBody).toBe(
      "<p>Hi <strong>Anna</strong></p><ul><li>one</li></ul>" +
        '<p><span>bad</span> <a href="https://bat.example/doc" target="_blank" rel="noopener noreferrer">doc</a></p>',
    );
    expect(saved.textBody).toBe("Hi Anna\n * one\n\nbad doc <https://bat.example/doc>");
  });

  it("sends the From address's signature in both forms, frozen into the draft", async () => {
    await updateManagedAddress(testContext(), fixture.hello, {
      signatureHtml: storedSignature('<p>Ada<br><em>Bat Labs</em><img src="https://t.example/x.png"></p>'),
    });
    await updateManagedAddress(testContext(), fixture.billing, {
      signatureHtml: storedSignature("<p>Accounts team</p>"),
    });
    // Written from hello, then switched to billing: billing's signature goes.
    const draft = await draftWith("<p>The invoice is attached.</p>");
    const switched = await saveDraft(ctx, {
      draftId: draft.id,
      expectedRevision: draft.revision,
      accountId: fixture.billing,
      subject: "Invoice",
      html: "<p>The invoice is attached.</p>",
      recipients: [{ type: "TO", address: "ada@lovelace.example" }],
    });
    const queued = await queueDraft(ctx, {
      draftId: switched.id,
      expectedRevision: switched.revision,
    });
    const message = await prisma.message.findUniqueOrThrow({ where: { id: queued.messageId } });
    expect(message.textBody).toBe("The invoice is attached.\n\n-- \nAccounts team");
    const html = stored.get(`messages/${queued.messageId}/body.html`);
    expect(html).toBe('<p>The invoice is attached.</p><div class="batmail-signature">-- <br><p>Accounts team</p></div>');
    const frozen = await prisma.draft.findUniqueOrThrow({ where: { id: switched.id } });
    expect(frozen).toMatchObject({ status: "QUEUED", htmlBody: html, textBody: message.textBody });

    // Left out of one message: none.
    const plain = await draftWith("<p>No signature here.</p>");
    const without = await saveDraft(ctx, {
      draftId: plain.id,
      expectedRevision: plain.revision,
      accountId: fixture.hello,
      subject: "Quick",
      html: "<p>No signature here.</p>",
      includeSignature: false,
      recipients: [{ type: "TO", address: "ada@lovelace.example" }],
    });
    const second = await queueDraft(ctx, {
      draftId: without.id,
      expectedRevision: without.revision,
    });
    expect((await prisma.message.findUniqueOrThrow({ where: { id: second.messageId } })).textBody).toBe(
      "No signature here.",
    );
  });

  it("refuses an oversized signature in the database too", async () => {
    await expect(
      prisma.account.update({ where: { id: fixture.billing }, data: { signatureHtml: "x".repeat(20_001) } }),
    ).rejects.toThrow(/accounts_signature_html_length_check/);
  });
});

describe("contacts and suggestions", () => {
  let fixture: Fixture;

  beforeAll(async () => {
    fixture = await fixtureFor("contacts");
  });

  it("counts the people each address mails and is mailed by, as mail lands", async () => {
    await receive([fixture.hello, fixture.billing], "Anna@Lindqvist.example", "Anna Lindqvist");
    await receive([fixture.hello], "anna@lindqvist.example", null);
    await sent(fixture, fixture.hello, [
      { address: "anna@lindqvist.example", name: "Anna L." },
      { address: "omar@example.net", type: "CC" },
      { address: "hidden@example.net", type: "BCC" },
      { address: "replies@example.net", type: "REPLY_TO" },
      { address: "not an address" },
    ]);
    await receive([fixture.hello], "no-name@example.org", "no-name@example.org");
    expect(await contactsOf(fixture.hello)).toEqual([
      // The latest name wins; a bare address doesn't erase a known one.
      { normalizedAddress: "anna@lindqvist.example", address: "anna@lindqvist.example", displayName: "Anna L.", sentCount: 1, receivedCount: 2 },
      { normalizedAddress: "hidden@example.net", address: "hidden@example.net", displayName: null, sentCount: 1, receivedCount: 0 },
      // A name that is just the address says nothing.
      { normalizedAddress: "no-name@example.org", address: "no-name@example.org", displayName: null, sentCount: 0, receivedCount: 1 },
      { normalizedAddress: "omar@example.net", address: "omar@example.net", displayName: null, sentCount: 1, receivedCount: 0 },
    ]);
    expect(await contactsOf(fixture.billing)).toEqual([
      { normalizedAddress: "anna@lindqvist.example", address: "Anna@Lindqvist.example", displayName: "Anna Lindqvist", sentCount: 0, receivedCount: 1 },
    ]);
    // A copy that already exists isn't counted again.
    const messageId = await receive([fixture.billing], "zed@example.com", "Zed");
    await prisma.mailboxItem.createMany({
      data: [{ messageId, accountId: fixture.billing, folder: "INBOX" }],
      skipDuplicates: true,
    });
    expect((await contactsOf(fixture.billing)).find((row) => row.normalizedAddress === "zed@example.com")?.receivedCount).toBe(1);
  });

  it("suggests by address or any word of the name, people written to first", async () => {
    await receive([fixture.hello], "annika@news.example", "Annika News");
    await receive([fixture.hello], "annika@news.example", "Annika News");
    await receive([fixture.hello], "annika@news.example", "Annika News");
    const ann = await suggestContacts(ctx, { query: "ann" });
    // Anna was written to; Annika only wrote, though more often.
    expect(ann.map((row) => row.address)).toEqual(["anna@lindqvist.example", "annika@news.example"]);
    expect(ann[0]).toMatchObject({ name: "Anna L.", sentCount: 1, receivedCount: 3 });
    // A word of the name, a domain, any case.
    expect((await suggestContacts(ctx, { query: "LINDQ" })).map((row) => row.address)).toEqual([
      "anna@lindqvist.example",
    ]);
    expect((await suggestContacts(ctx, { query: "news" })).map((row) => row.address)).toEqual([
      "annika@news.example",
    ]);
    // Already chosen ones aren't offered again.
    expect(
      (await suggestContacts(ctx, { query: "ann", exclude: ["ANNA@lindqvist.example"] })).map(
        (row) => row.address,
      ),
    ).toEqual(["annika@news.example"]);
    // Wildcards are letters, and nothing is a search for nothing.
    expect(await suggestContacts(ctx, { query: "%" })).toEqual([]);
    expect(await suggestContacts(ctx, { query: "_" })).toEqual([]);
    expect(await suggestContacts(ctx, { query: "  " })).toEqual([]);
    expect((await suggestContacts(ctx, { query: "a" })).length).toBeLessThanOrEqual(8);
  });

  it("hides an archived domain's people and deletes a deleted domain's", async () => {
    const second = await fixtureFor("contacts-second");
    await receive([second.hello], "only-here@example.com", "Only Here");
    expect((await suggestContacts(ctx, { query: "only-here" })).length).toBe(1);

    const archivePlan = await describeDomainLifecycle(testContext(), second.domainId);
    await archiveDomain(testContext(), second.domainId, { cleanup: [], planHash: archivePlan.planHash });
    expect(await suggestContacts(ctx, { query: "only-here" })).toEqual([]);
    expect(await prisma.contact.count({ where: { accountId: second.hello } })).toBe(1);

    const deletePlan = await describeDomainLifecycle(testContext(), second.domainId);
    await deleteDomain(testContext(), second.domainId, {
      confirmName: second.domainName,
      cleanup: [],
      planHash: deletePlan.planHash,
    });
    expect(await prisma.contact.count({ where: { accountId: { in: [second.hello, second.billing] } } })).toBe(0);
    expect(await prisma.account.findUniqueOrThrow({ where: { id: second.hello } })).toMatchObject({
      signatureHtml: null,
      displayName: null,
    });
  });
});
