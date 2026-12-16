import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  attemptFindFirst: vi.fn(),
  attemptUpdate: vi.fn(),
  attachmentFindFirst: vi.fn(),
  draftFindFirst: vi.fn(),
  draftUpdateMany: vi.fn(),
  messageFindFirst: vi.fn(),
  draftAttachmentFindMany: vi.fn(),
  mailboxFindMany: vi.fn(),
  transaction: vi.fn(),
  txUpdateMany: vi.fn(),
  txAudit: vi.fn(),
  readMailObject: vi.fn(),
  openMailObjectStream: vi.fn(),
  queueOutboundMessage: vi.fn(),
  reserve: vi.fn(),
  complete: vi.fn(),
  enqueueJob: vi.fn(),
  attemptFindFirstForDraft: vi.fn(),
}));

vi.mock("@/platform/session", () => ({ requireSession: mocks.requireSession }));
vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    deliveryAttempt: {
      findFirst: mocks.attemptFindFirst,
      update: mocks.attemptUpdate,
      updateMany: async (...args: unknown[]) => {
        await mocks.attemptUpdate(...args);
        return { count: 1 };
      },
    },
    messageAttachment: { findFirst: mocks.attachmentFindFirst },
    draft: { findFirst: mocks.draftFindFirst, updateMany: mocks.draftUpdateMany },
    message: { findFirst: mocks.messageFindFirst },
    draftAttachment: { findMany: mocks.draftAttachmentFindMany },
    // No copy named is in an archived mailbox.
    mailboxItem: { findMany: mocks.mailboxFindMany, count: vi.fn(async () => 0) },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/platform/storage/mail-objects", () => ({
  readMailObject: mocks.readMailObject,
  openMailObjectStream: mocks.openMailObjectStream,
  configuredMailBucket: (bucket: string) => bucket,
  putMailObject: vi.fn(),
  deleteMailObject: vi.fn(),
}));
vi.mock("@/modules/outbound/infrastructure/queue-outbound", async (original) => ({
  ...(await original<typeof import("@/modules/outbound/infrastructure/queue-outbound")>()),
  queueOutboundMessage: mocks.queueOutboundMessage,
  reserveOutboundMessage: mocks.reserve,
  completeOutboundQueue: mocks.complete,
}));
vi.mock("@/platform/jobs/infrastructure/job-queue", () => ({ enqueueJob: mocks.enqueueJob }));

import { deliverAttempt } from "@/modules/outbound/infrastructure/deliver-attempt";
import { ResendSending } from "@/platform/email-providers/resend/resend-adapter";
import { GET as download } from "@/app/api/attachments/[id]/route";
import { POST as upload } from "@/app/api/drafts/[id]/attachments/route";
import { queueDraft } from "@/modules/drafts/infrastructure/draft-service";
import { bulkMailboxAction } from "@/modules/mailbox/infrastructure/mailbox-service";
import { testContext } from "../support/context";

const ctx = testContext();

const fileBytes = new TextEncoder().encode("%PDF-1.7 notes");
const sha = crypto.createHash("sha256").update(fileBytes).digest("hex");

function attempt(attachmentSha = sha, withObject = true) {
  return {
    id: "attempt-a",
    provider: "resend",
    status: "QUEUED",
    providerIdempotencyKey: "batmail-attempt-a",
    startedAt: null,
    message: {
      id: "message-a",
      fromAddress: "owner@bat.example",
      fromName: null,
      subject: "With a file",
      textBody: "See attached",
      headers: {},
      recipients: [{ type: "TO", address: "person@example.net", ordinal: 0 }],
      attachments: [
        {
          id: "attachment-a",
          filename: "notes.pdf",
          declaredContentType: "application/pdf",
          detectedContentType: "application/pdf",
          sha256: attachmentSha,
        },
      ],
      storageObjects: withObject
        ? [{ kind: "ATTACHMENT", state: "AVAILABLE", attachmentId: "attachment-a", objectKey: "quarantine/drafts/d/a" }]
        : [],
      sendingAccount: { id: "account-a", domainId: "domain-a", domain: { id: "domain-a" } },
    },
  };
}

describe("sending composer files inside the email", () => {
  const send = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    send.mockResolvedValue({ providerMessageId: "provider-a" });
    mocks.readMailObject.mockResolvedValue(fileBytes);
    mocks.transaction.mockImplementation(async (work) =>
      work({
        $executeRaw: vi.fn(),
        // The send-time guard: the domain is in use.
        domain: { findFirst: vi.fn(async () => ({ lifecycle: "ACTIVE" })) },
        deliveryAttempt: { update: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
        message: { update: vi.fn() },
        providerMailEvent: { findMany: vi.fn(async () => []), updateMany: vi.fn(async () => ({ count: 0 })), findFirst: vi.fn() },
        auditEvent: { createMany: vi.fn() },
      }),
    );
  });
  const deliver = () =>
    deliverAttempt(ctx, {
      deliveryAttemptId: "attempt-a",
      sending: {
        provider: "resend",
        idempotencyWindowMs: 24 * 60 * 60 * 1000,
        send,
        lookUp: vi.fn(),
      },
    });

  it("reads each file from storage and passes its bytes to the provider", async () => {
    mocks.attemptFindFirst.mockResolvedValue(attempt());
    await deliver();
    const payload = send.mock.calls[0][0];
    expect(payload.attachments).toEqual([
      { filename: "notes.pdf", bytes: fileBytes, contentType: "application/pdf" },
    ]);
    expect(mocks.readMailObject).toHaveBeenCalledWith({ bucket: "attachments", key: "quarantine/drafts/d/a" });
  });

  it("hands Resend the file's bytes inside the email, with the same idempotency key", async () => {
    const resendSend = vi.fn().mockResolvedValue({ data: { id: "provider-a" }, error: null });
    const sending = new ResendSending({ emails: { send: resendSend } } as never);
    await sending.send(
      {
        from: "owner@bat.example",
        to: ["person@example.net"],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: "With a file",
        text: "See attached",
        html: null,
        headers: {},
        attachments: [{ filename: "notes.pdf", bytes: fileBytes, contentType: "application/pdf" }],
      },
      "batmail-attempt-a",
    );
    expect(resendSend.mock.calls[0][0].attachments).toEqual([
      { filename: "notes.pdf", content: Buffer.from(fileBytes), contentType: "application/pdf" },
    ]);
    expect(resendSend.mock.calls[0][1]).toEqual({ idempotencyKey: "batmail-attempt-a" });
  });

  it("never sends a file whose stored bytes changed, or a missing one", async () => {
    mocks.attemptFindFirst.mockResolvedValue(attempt("0".repeat(64)));
    await expect(deliver()).rejects.toMatchObject({ category: "PERMANENT", code: "ATTACHMENT_CHECKSUM_MISMATCH" });
    mocks.attemptFindFirst.mockResolvedValue(attempt(sha, false));
    await expect(deliver()).rejects.toMatchObject({ code: "ATTACHMENT_MISSING" });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("sending a draft claims and reserves it in one transaction", () => {
  const draft = {
    id: "01984d40-67d0-7bd1-bb56-34c144230501",
    accountId: "account-a",
    status: "ACTIVE",
    queuedMessageId: null as string | null,
    revision: 3,
    parentMessageId: null,
    threadId: null,
    subject: "Hi",
    textBody: "x",
    htmlBody: "<div>x</div>",
    recipients: [{ type: "TO", address: "person@example.net" }],
  };
  const ready = {
    id: "f",
    state: "READY",
    filename: "notes.pdf",
    declaredContentType: "application/pdf",
    detectedContentType: "application/pdf",
    sizeBytes: BigInt(14),
    sha256: sha,
    bucket: "attachments",
    objectKey: "quarantine/drafts/d/f",
  };
  const tx = {
    queryRaw: vi.fn(),
    count: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    audit: vi.fn(),
    account: vi.fn(),
  };
  let txClient: unknown;
  const send = (expectedRevision?: number) =>
    queueDraft(ctx, {
      draftId: draft.id,
      expectedRevision,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.draftFindFirst.mockResolvedValue({ ...draft });
    tx.queryRaw.mockResolvedValue([{ revision: 3, status: "ACTIVE", queued_message_id: null }]);
    tx.count.mockResolvedValue(0);
    tx.findMany.mockResolvedValue([ready]);
    tx.account.mockResolvedValue({ signatureHtml: null });
    mocks.reserve.mockResolvedValue({ messageId: "m", deliveryAttemptId: "a", status: "QUEUED", idempotentReplay: false, needsCompletion: true });
    mocks.complete.mockResolvedValue(undefined);
    mocks.attemptFindFirst.mockResolvedValue({ id: "a" });
    mocks.transaction.mockImplementation(async (work) => {
      txClient = {
        $queryRaw: tx.queryRaw,
        draftAttachment: { count: tx.count, findMany: tx.findMany },
        message: { findFirst: vi.fn() },
        account: { findFirst: tx.account },
        draft: { update: tx.update },
        auditEvent: { createMany: tx.audit },
      };
      return work(txClient);
    });
  });

  it("reserves the message, links the draft and stages the backstop in the claim's transaction", async () => {
    // After the claim, the draft reads as QUEUED and linked.
    mocks.draftFindFirst.mockResolvedValueOnce({ ...draft }).mockResolvedValue({ ...draft, status: "QUEUED", queuedMessageId: "m" });
    expect(await send(3)).toEqual({ messageId: "m", idempotentReplay: false });
    expect(mocks.reserve.mock.calls[0][0]).toBe(txClient);
    expect(mocks.reserve.mock.calls[0][1]).toBe(ctx);
    expect(mocks.reserve.mock.calls[0][2]).toMatchObject({
      clientIdempotencyKey: `draft:${draft.id}:revision:3`,
      attachments: [expect.objectContaining({ draftAttachmentId: "f", sha256: sha })],
    });
    // The body as sent is frozen into the draft in the same update.
    expect(tx.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: "QUEUED", queuedMessageId: "m", htmlBody: "<div>x</div>", textBody: "x" },
      }),
    );
    expect(mocks.enqueueJob.mock.calls[0][0]).toBe(txClient);
    expect(mocks.enqueueJob.mock.calls[0][1]).toBe(ctx);
    expect(mocks.enqueueJob.mock.calls[0][2]).toMatchObject({
      type: "mail.complete_draft_send",
      payload: { draftId: draft.id },
    });
    // Then finished straight away (the job is only the backstop).
    expect(mocks.complete).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ messageId: "m", deliveryAttemptId: "a", html: "<div>x</div>" }),
    );
  });

  it("a refusal rolls the whole claim back: nothing is released, because nothing was claimed", async () => {
    const { OutboundCommandError } = await import("@/modules/outbound/infrastructure/queue-outbound");
    mocks.reserve.mockRejectedValueOnce(new OutboundCommandError("SENDING_ACCOUNT_NOT_FOUND"));
    await expect(send(3)).rejects.toMatchObject({ code: "SENDING_ACCOUNT_NOT_FOUND" });
    expect(tx.update).not.toHaveBeenCalled();
    expect(mocks.draftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("publishes nothing when the draft changed or a file is still being checked", async () => {
    await expect(send(2)).rejects.toMatchObject({ code: "DRAFT_REVISION_CONFLICT" });
    tx.queryRaw.mockResolvedValue([{ revision: 4, status: "ACTIVE", queued_message_id: null }]);
    await expect(send()).rejects.toMatchObject({ code: "DRAFT_REVISION_CONFLICT" });
    tx.queryRaw.mockResolvedValue([{ revision: 3, status: "ACTIVE", queued_message_id: null }]);
    tx.count.mockResolvedValue(1);
    await expect(send(3)).rejects.toMatchObject({ code: "ATTACHMENTS_NOT_READY" });
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("a claimed draft is always linked: a retry replays it and finishes it if needed", async () => {
    mocks.draftFindFirst.mockResolvedValue({ ...draft, status: "QUEUED", queuedMessageId: "m" });
    expect(await send(3)).toEqual({ messageId: "m", idempotentReplay: true });
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(mocks.complete).toHaveBeenCalledWith(ctx, expect.objectContaining({ messageId: "m" }));
  });

  it("an earlier unlinked claim is resolved under the lock: an existing reservation is linked, not doubled", async () => {
    mocks.draftFindFirst.mockResolvedValue({ ...draft, status: "QUEUED", queuedMessageId: null });
    tx.queryRaw.mockResolvedValue([{ revision: 3, status: "QUEUED", queued_message_id: null }]);
    mocks.reserve.mockResolvedValue({ messageId: "m-old", deliveryAttemptId: "a", status: "QUEUED", idempotentReplay: true, needsCompletion: false });
    expect(await send(3)).toEqual({ messageId: "m-old", idempotentReplay: true });
    expect(tx.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "QUEUED", queuedMessageId: "m-old" }) }),
    );
  });

  it("a failure finishing the message doesn't fail the send: the backstop job finishes it", async () => {
    mocks.draftFindFirst.mockResolvedValueOnce({ ...draft }).mockResolvedValue({ ...draft, status: "QUEUED", queuedMessageId: "m" });
    mocks.complete.mockRejectedValueOnce(new Error("storage down"));
    expect(await send(3)).toEqual({ messageId: "m", idempotentReplay: false });
  });
});

describe("the backstop job finishes a claimed send", () => {
  beforeEach(() => vi.clearAllMocks());
  it("finishes the linked message from the frozen draft, and ignores anything else", async () => {
    const { completeDraftSend } = await import("@/modules/drafts/infrastructure/draft-service");
    mocks.draftFindFirst.mockResolvedValue({ accountId: "account-a", htmlBody: "<p>x</p>", queuedMessageId: "m" });
    mocks.attemptFindFirst.mockResolvedValue({ id: "a" });
    expect(
      await completeDraftSend(ctx, { draftId: "d" }),
    ).toEqual({ completed: true });
    expect(mocks.draftFindFirst.mock.calls[0][0].where).toMatchObject({ status: "QUEUED" });
    expect(mocks.complete).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ messageId: "m", deliveryAttemptId: "a", html: "<p>x</p>", accountId: "account-a" }),
    );
    mocks.draftFindFirst.mockResolvedValue(null);
    expect(
      await completeDraftSend(ctx, { draftId: "d" }),
    ).toEqual({ completed: false });
  });
});

describe("downloads stream through the app", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireSession.mockResolvedValue({ ctx: { actor: "owner" as const, source: "browser", correlationId: "corr-test", now: () => new Date() } });
    mocks.readMailObject.mockResolvedValue(fileBytes);
  });

  it("returns the bytes as a download, never a link to storage", async () => {
    mocks.attachmentFindFirst.mockResolvedValue({
      id: "a",
      messageId: "m",
      filename: "Rapport été.pdf",
      riskReasons: [],
      storageObject: { objectKey: "messages/m/a" },
    });
    // Storage hands the file over in chunks, each only when asked for.
    const chunks = [fileBytes.slice(0, 2), fileBytes.slice(2)];
    let pulls = 0;
    mocks.openMailObjectStream.mockResolvedValue({
      sizeBytes: fileBytes.byteLength,
      stream: new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = chunks[pulls++];
            if (chunk) controller.enqueue(chunk);
            else controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
    });
    const response = await download(new NextRequest("http://localhost/api/attachments/a"), {
      params: Promise.resolve({ id: "a" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    // Streamed: nothing is read before the browser takes it,
    // and the whole file is never loaded first.
    expect(pulls).toBe(0);
    expect(mocks.readMailObject).not.toHaveBeenCalled();
    expect(response.headers.get("content-length")).toBe(String(fileBytes.byteLength));
    expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(fileBytes));
    expect(pulls).toBeGreaterThan(chunks.length);
    expect(mocks.openMailObjectStream).toHaveBeenCalledWith({ bucket: "attachments", key: "messages/m/a" });
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toBe(
      `attachment; filename="Rapport _t_.pdf"; filename*=UTF-8''Rapport%20%C3%A9t%C3%A9.pdf`,
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    // Scanned clean, or not scanned because no scanner is configured.
    expect(mocks.attachmentFindFirst.mock.calls[0][0].where).toMatchObject({
      scanStatus: { in: ["CLEAN", "UNSCANNED"] },
    });
  });

  it("refuses an unknown file or one not cleared", async () => {
    mocks.attachmentFindFirst.mockResolvedValue(null);
    const response = await download(new NextRequest("http://localhost/api/attachments/a"), {
      params: Promise.resolve({ id: "a" }),
    });
    expect(response.status).toBe(404);
    expect(mocks.openMailObjectStream).not.toHaveBeenCalled();
  });
});

describe("upload request size", () => {
  it("refuses a body over 30 MB before reading it", async () => {
    mocks.requireSession.mockResolvedValue({ ctx: { actor: "owner" as const, source: "browser", correlationId: "corr-test", now: () => new Date() } });
    const request = new NextRequest("http://localhost/api/drafts/d/attachments", {
      method: "POST",
      body: "x",
      headers: { "content-length": String(31 * 1024 * 1024), "content-type": "multipart/form-data; boundary=x" },
    });
    const response = await upload(request, { params: Promise.resolve({ id: "d" }) });
    expect(response.status).toBe(413);
  });
});

describe("bulk Trash and restore are idempotent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mailboxFindMany.mockResolvedValue([{ id: "i", folder: "INBOX", previousFolder: null, labels: [] }]);
    mocks.transaction.mockImplementation(async (work) =>
      work({ mailboxItem: { updateMany: mocks.txUpdateMany }, auditEvent: { createMany: mocks.txAudit } }),
    );
  });
  const run = (action: "trash" | "restore") =>
    bulkMailboxAction(ctx, {
      targets: [{ messageId: "m", accountId: "a" }],
      action,
    });

  it("trashes only what isn't in Trash, and restores only what is", async () => {
    await run("trash");
    expect(mocks.mailboxFindMany.mock.calls[0][0].where.folder).toEqual({ not: "TRASH" });
    await run("restore");
    expect(mocks.mailboxFindMany.mock.calls[1][0].where.folder).toBe("TRASH");
  });

  it("guards each move by the folder it was read in", async () => {
    await run("trash");
    expect(mocks.txUpdateMany.mock.calls[0][0]).toMatchObject({
      where: { id: "i", folder: "INBOX" },
      data: { folder: "TRASH", previousFolder: "INBOX" },
    });
  });
});
