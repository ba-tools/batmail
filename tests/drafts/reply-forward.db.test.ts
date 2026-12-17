/**
 * Replies and forwards start with the original: a reply quotes it and goes
 * to its Reply-To when it names one; a forward carries its text and its
 * files, copied inside storage (never through the browser) into the draft's
 * quarantine, to be checked again before sending. Runs on the throwaway
 * loopback Postgres of the guarded migration validation; storage is in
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

const storage = vi.hoisted(() => ({
  copies: [] as Array<{ sourceBucket: string; sourceKey: string; key: string }>,
  deleted: [] as string[],
  reads: 0,
  failCopyAfter: Infinity,
  serve: null as Uint8Array | null,
}));

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `forward-${bucket}`,
  async putMailObject() {},
  async copyMailObject(input: { sourceBucket: string; sourceKey: string; key: string }) {
    if (storage.copies.length >= storage.failCopyAfter) throw new Error("storage unavailable");
    storage.copies.push({ sourceBucket: input.sourceBucket, sourceKey: input.sourceKey, key: input.key });
  },
  async readMailObject() {
    storage.reads += 1;
    if (storage.serve) return storage.serve;
    throw new Error("NoSuchKey");
  },
  async deleteMailObject(input: { key: string }) {
    storage.deleted.push(input.key);
  },
  async headMailObject() {
    return null;
  },
  async listMailObjects() {
    return [];
  },
}));

import { prisma } from "@/platform/db/prisma";
import { createDraft } from "@/modules/drafts/infrastructure/draft-service";
import { checkDraftAttachment, listDraftAttachments } from "@/modules/drafts/infrastructure/draft-attachments";
import { testContext } from "../support/context";

const ctx = testContext();

type Fixture = { domainName: string; hello: string };

async function fixture(): Promise<Fixture> {
  const run = crypto.randomBytes(4).toString("hex");
  const domainName = `forward-${run}.example.com`;
  const connection = await prisma.providerConnection.create({
    data: { provider: "resend", name: `Resend ${run}`, capabilities: ["receiving", "sending"], checkedAt: new Date() },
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
  const hello = (await prisma.account.create({ data: { domainId, emailAddress: `hello@${domainName}` } })).id;
  return { domainName, hello };
}

type FileSpec = {
  filename: string;
  bytes: number;
  scanStatus?: "CLEAN" | "INFECTED" | "UNSCANNED";
  riskReasons?: string[];
  stored?: boolean;
};

async function received(
  accountId: string,
  input: {
    replyTo?: string;
    to?: string[];
    cc?: string[];
    files?: FileSpec[];
  } = {},
) {
  const thread = await prisma.thread.create({ data: {} });
  const message = await prisma.message.create({
    data: {
      threadId: thread.id,
      direction: "INBOUND",
      status: "STAGING",
      provider: "resend",
      providerMessageId: `re-${crypto.randomUUID()}`,
      providerTimestamp: new Date("2026-03-04T23:30:00Z"),
      rfcMessageId: `<${crypto.randomUUID()}@example.net>`,
      fromAddress: "ada@example.com",
      fromName: "Ada Lovelace",
      subject: "The engine notes",
      textBody: "Notes attached.\nSee page two.",
    },
  });
  const recipients = [
    ...(input.to ?? []).map((address) => ({ type: "TO" as const, address })),
    ...(input.cc ?? []).map((address) => ({ type: "CC" as const, address })),
    ...(input.replyTo ? [{ type: "REPLY_TO" as const, address: input.replyTo }] : []),
  ];
  if (recipients.length > 0) {
    await prisma.messageRecipient.createMany({
      data: recipients.map((recipient, ordinal) => ({
        messageId: message.id,
        type: recipient.type,
        address: recipient.address,
        normalizedAddress: recipient.address.toLowerCase(),
        ordinal,
      })),
    });
  }
  for (const [index, file] of (input.files ?? []).entries()) {
    const attachment = await prisma.messageAttachment.create({
      data: {
        messageId: message.id,
        partOrdinal: index,
        filename: file.filename,
        declaredContentType: "application/pdf",
        sizeBytes: BigInt(file.bytes),
        sha256: crypto.createHash("sha256").update(file.filename).digest("hex"),
        scanStatus: file.scanStatus ?? "CLEAN",
        riskReasons: file.riskReasons ?? [],
        riskCheckedAt: new Date(),
      },
    });
    await prisma.storageObject.create({
      data: {
        messageId: message.id,
        attachmentId: attachment.id,
        kind: "ATTACHMENT",
        bucket: "forward-attachments",
        objectKey: `messages/${message.id}/attachments/${attachment.id}`,
        state: file.stored === false ? "MISSING" : "AVAILABLE",
      },
    });
  }
  // Content is frozen once the message is ready, as the pipeline commits it.
  await prisma.message.update({ where: { id: message.id }, data: { status: "READY", readyAt: new Date() } });
  await prisma.mailboxItem.create({ data: { messageId: message.id, accountId, folder: "INBOX" } });
  return message.id;
}

describe("replies quote the original", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  });

  it("quotes the original under an attribution line, and goes to the sender", async () => {
    const parentMessageId = await received(f.hello, { to: [`hello@${f.domainName}`] });
    const draft = await createDraft(ctx, {
      accountId: f.hello,
      mode: "reply",
      parentMessageId,
      timeZone: "UTC",
    });
    expect(draft.subject).toBe("Re: The engine notes");
    expect(draft.recipients.map((recipient) => [recipient.type, recipient.address])).toEqual([
      ["TO", "ada@example.com"],
    ]);
    expect(draft.htmlBody).toBe(
      "<p></p><p>On Mar 4, 2026, 11:30 PM, Ada Lovelace &lt;ada@example.com&gt; wrote:</p>" +
        "<blockquote><p>Notes attached.<br />See page two.</p></blockquote>",
    );
    // The plain-text alternative is written by the server, quote marks and all.
    expect(draft.textBody).toContain("> Notes attached.");
  });

  it("goes to the Reply-To address when the original names one", async () => {
    const parentMessageId = await received(f.hello, {
      replyTo: "notes-list@example.org",
      to: [`hello@${f.domainName}`, "grace@example.net"],
      cc: ["charles@example.org"],
    });
    const reply = await createDraft(ctx, { accountId: f.hello, mode: "reply", parentMessageId });
    expect(reply.recipients.map((recipient) => recipient.address)).toEqual(["notes-list@example.org"]);
    const all = await createDraft(ctx, { accountId: f.hello, mode: "replyAll", parentMessageId });
    expect(all.recipients.map((recipient) => [recipient.type, recipient.address])).toEqual([
      ["TO", "notes-list@example.org"],
      ["TO", "grace@example.net"],
      ["CC", "charles@example.org"],
    ]);
  });

  it("keeps a body the caller gave instead of quoting", async () => {
    const parentMessageId = await received(f.hello);
    const draft = await createDraft(ctx, {
      accountId: f.hello,
      mode: "reply",
      parentMessageId,
      html: "<p>Short answer</p>",
    });
    expect(draft.htmlBody).toBe("<p>Short answer</p>");
  });
});

describe("forwards carry the original and its files", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  });

  it("copies the files inside storage into the draft's quarantine, to be checked again", async () => {
    storage.copies.length = 0;
    storage.reads = 0;
    const parentMessageId = await received(f.hello, {
      to: [`hello@${f.domainName}`],
      files: [
        { filename: "notes.pdf", bytes: 1_000 },
        { filename: "diagram.pdf", bytes: 2_000, scanStatus: "UNSCANNED" },
        { filename: "virus.pdf", bytes: 10, scanStatus: "INFECTED" },
        { filename: "macro.pdf", bytes: 10, riskReasons: ["MACROS"] },
        { filename: "lost.pdf", bytes: 10, stored: false },
        { filename: "huge.pdf", bytes: 26_000_000 },
      ],
    });
    const draft = await createDraft(ctx, {
      accountId: f.hello,
      mode: "forward",
      parentMessageId,
      timeZone: "UTC",
    });
    expect(draft.subject).toBe("Fwd: The engine notes");
    expect(draft.recipients).toEqual([]);
    expect(draft.htmlBody).toContain("---------- Forwarded message ----------<br />From: Ada Lovelace");
    expect(draft.htmlBody).toContain("<p>Notes attached.<br />See page two.</p>");
    expect("forwardSkipped" in draft && draft.forwardSkipped).toBe(4);

    const files = await listDraftAttachments(ctx, draft.id);
    expect(files.map((file) => [file.filename, file.state, file.sizeBytes])).toEqual([
      ["notes.pdf", "CHECKING", 1_000],
      ["diagram.pdf", "CHECKING", 2_000],
    ]);
    // Copied within storage; the app never read the bytes.
    expect(storage.reads).toBe(0);
    expect(storage.copies).toHaveLength(2);
    for (const copy of storage.copies) {
      expect(copy.sourceBucket).toBe("forward-attachments");
      expect(copy.sourceKey).toMatch(new RegExp(`^messages/${parentMessageId}/attachments/`));
      expect(copy.key).toMatch(new RegExp(`^quarantine/drafts/${draft.id}/`));
    }
    const rows = await prisma.draftAttachment.findMany({ where: { draftId: draft.id } });
    const checks = await prisma.job.findMany({
      where: { type: "mail.check_draft_attachment", idempotencyKey: { in: rows.map((row) => `check-draft-attachment:${row.id}`) } },
    });
    expect(checks).toHaveLength(2);
    expect(
      await prisma.auditEvent.count({ where: { action: "mail.draft.attachment.add", targetId: draft.id } }),
    ).toBe(1);
  });

  it("makes a forwarded file ready to send when no virus scanner is set up", async () => {
    // The fixture stores a file's checksum as that of its name, so serving the
    // name's bytes makes the stored copy match.
    const parentMessageId = await received(f.hello, {
      files: [{ filename: "plan.pdf", bytes: 8, scanStatus: "UNSCANNED" }],
    });
    const draft = await createDraft(ctx, { accountId: f.hello, mode: "forward", parentMessageId });
    const [row] = await prisma.draftAttachment.findMany({ where: { draftId: draft.id } });
    storage.serve = new TextEncoder().encode("plan.pdf");
    try {
      const noScanner = {
        scan: vi.fn(async () => ({ status: "UNSCANNED" as const, detailCode: "NO_SCANNER" as const })),
      };
      const result = await checkDraftAttachment(ctx, { attachmentId: row.id, scanner: noScanner });
      expect(result.outcome).toBe("ready");
    } finally {
      storage.serve = null;
    }
    expect(await prisma.draftAttachment.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      state: "READY",
      scanStatus: "UNSCANNED",
    });
  });

  it("copies once for a retried create", async () => {
    storage.copies.length = 0;
    const parentMessageId = await received(f.hello, { files: [{ filename: "one.pdf", bytes: 5 }] });
    const key = crypto.randomUUID();
    const first = await createDraft(ctx, { accountId: f.hello, mode: "forward", parentMessageId, clientIdempotencyKey: key });
    const again = await createDraft(ctx, { accountId: f.hello, mode: "forward", parentMessageId, clientIdempotencyKey: key });
    expect(again.id).toBe(first.id);
    expect(storage.copies).toHaveLength(1);
  });

  it("removes the copies it made when storage fails part-way", async () => {
    storage.copies.length = 0;
    storage.deleted.length = 0;
    storage.failCopyAfter = 1;
    const parentMessageId = await received(f.hello, {
      files: [
        { filename: "a.pdf", bytes: 5 },
        { filename: "b.pdf", bytes: 5 },
      ],
    });
    const before = await prisma.draft.count();
    await expect(
      createDraft(ctx, { accountId: f.hello, mode: "forward", parentMessageId }),
    ).rejects.toThrow("storage unavailable");
    storage.failCopyAfter = Infinity;
    expect(storage.deleted).toEqual([storage.copies[0].key]);
    expect(await prisma.draft.count()).toBe(before);
  });
});
