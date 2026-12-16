import type { RequestContext } from "@/platform/context";
import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import type {
  InboundNotice,
  RawInboundEmail,
  ReceivingProvider,
} from "@/platform/email-providers/capabilities";
import { MailProviderError } from "@/platform/email-providers/mail-provider";

const mocks = vi.hoisted(() => ({
  receiptCreate: vi.fn(),
  receiptFindUnique: vi.fn(),
  receiptUpdateMany: vi.fn(),
  receiptUpdate: vi.fn(),
  messageFindFirst: vi.fn(),
  accountFindMany: vi.fn(),
  storageObjectUpdate: vi.fn(),
  attachmentUpdate: vi.fn(),
  transaction: vi.fn(),
  putMailObject: vi.fn(),
  appendAuditEvent: vi.fn(),
  logPrivateError: vi.fn(),
  tx: {
    threadCreate: vi.fn(),
    messageCreate: vi.fn(),
    messageUpdate: vi.fn(),
    recipientCreateMany: vi.fn(),
    attachmentCreateMany: vi.fn(),
    storageObjectCreateMany: vi.fn(),
    mailboxItemCreateMany: vi.fn(),
    receiptUpdate: vi.fn(),
  },
  enqueueJob: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    inboundReceipt: {
      create: mocks.receiptCreate,
      findUnique: mocks.receiptFindUnique,
      updateMany: mocks.receiptUpdateMany,
      update: mocks.receiptUpdate,
      // When the receipt was first seen.
      findFirstOrThrow: async () => ({ firstSeenAt: new Date("2026-12-02T12:00:00.000Z") }),
    },
    message: { findFirst: mocks.messageFindFirst },
    account: { findMany: mocks.accountFindMany },
    // A domain in use: only live addresses match.
    domain: { findFirst: async () => ({ lifecycle: "ACTIVE", receivingSince: null }) },
    // Stored only while not purged.
    storageObject: { updateMany: mocks.storageObjectUpdate },
    messageAttachment: { update: mocks.attachmentUpdate },
    $transaction: mocks.transaction,
  },
}));

vi.mock("@/platform/storage/mail-objects", () => ({
  configuredMailBucket: (bucket: string) =>
    bucket === "bodies" ? "email-bodies" : "email-attachments",
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  putMailObject: mocks.putMailObject,
}));

vi.mock("@/platform/telemetry/safe-logging", () => ({
  logPrivateError: mocks.logPrivateError,
}));

vi.mock("@/platform/jobs/infrastructure/job-queue", () => ({
  enqueueJob: mocks.enqueueJob,
}));

// Routing reads the domain's addresses; the rest of its settings are
// empty here (the routing tests cover rules, aliases and the catch-all).
vi.mock("@/modules/routing/infrastructure/routing-config", () => ({
  loadRoutingConfig: async (ctx: RequestContext, domainId: string) => ({
    domainName: "example.com",
    addresses: await mocks.accountFindMany({ where: { domainId } }),
    aliases: [],
    catchAllAccountId: null,
    rules: [],
  }),
}));

vi.mock("@/platform/audit/infrastructure/audit-events", () => ({
  appendAuditEvent: mocks.appendAuditEvent,
}));

import { ingestInboundEmail } from "@/modules/inbound/infrastructure/inbound-pipeline";
import { testContext } from "../support/context";

const ctx = testContext();

const pdfBytes = Buffer.from("%PDF-1.4\nquarterly figures\n%%EOF\n");

function mimeFixture(
  authenticationResults: string[] = [
    "amazonses.com; spf=pass (sender is trusted) smtp.mailfrom=example.net; dkim=pass header.i=@example.net; dmarc=pass header.from=example.net",
  ],
) {
  return Buffer.from(
    [
      ...authenticationResults.map(
        (value) => `Authentication-Results: ${value}`,
      ),
      "From: Sender <sender@example.net>",
      "To: One <one@example.com>, two@example.com",
      "Subject: Hello",
      "Message-ID: <message-1@example.net>",
      "Date: Sat, 25 Jul 2026 12:00:00 +0000",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="outer"',
      "",
      "--outer",
      'Content-Type: multipart/alternative; boundary="inner"',
      "",
      "--inner",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Hello",
      "--inner",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>Hello</p>",
      "--inner--",
      "--outer",
      'Content-Type: application/pdf; name="figures.pdf"',
      'Content-Disposition: attachment; filename="figures.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      pdfBytes.toString("base64"),
      "--outer--",
      "",
    ].join("\r\n"),
  );
}

const sha256 = (bytes: Uint8Array) =>
  crypto.createHash("sha256").update(bytes).digest("hex");

const notice: InboundNotice = {
  providerMessageId: "provider-email-1",
  recipients: ["one@example.com"],
};

function rawEmail(overrides: Partial<RawInboundEmail> = {}): RawInboundEmail {
  return {
    providerMessageId: "provider-email-1",
    bytes: new Uint8Array(mimeFixture()),
    receivedAt: new Date("2026-07-25T12:00:01.000Z"),
    envelopeRecipients: ["One <one@example.com>", "two@example.com"],
    verdict: null,
    ...overrides,
  };
}

function receivingProvider(raw: RawInboundEmail = rawEmail()) {
  return {
    provider: "resend",
    maxRawBytes: 40 * 1024 * 1024,
    trustedAuthServIds: ["amazonses.com"],
    fetchRaw: vi.fn().mockResolvedValue(raw),
    acknowledge: vi.fn().mockResolvedValue(undefined),
    listRecent: vi.fn(),
  } satisfies ReceivingProvider;
}

const scanner = { scan: vi.fn() };

function input(
  receiving: ReceivingProvider,
  overrides: Record<string, unknown> = {},
) {
  return {
    domainId: "domain-a",
    connectionId: "connection-a",
    provider: "resend" as const,
    providerMessageId: "provider-email-1",
    source: "webhook" as const,
    notice,
    receiving,
    scanner,
    ...overrides,
  };
}

function duplicateReceipt() {
  mocks.receiptCreate.mockRejectedValue(
    new Prisma.PrismaClientKnownRequestError("duplicate receipt", {
      code: "P2002",
      clientVersion: "test",
    }),
  );
}

type StagedMessage = {
  id: string;
  status: string;
  attachments: Array<{ id: string; partOrdinal: number }>;
  storageObjects: Array<{
    id: string;
    kind: string;
    objectKey: string;
    attachmentId?: string | null;
    sha256?: string | null;
  }>;
};

let staged: StagedMessage | null;

describe("inbound pipeline", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) {
      if (typeof mock === "function") mock.mockReset();
    }
    for (const mock of Object.values(mocks.tx)) mock.mockReset();
    scanner.scan.mockReset();
    scanner.scan.mockResolvedValue({ status: "CLEAN", detailCode: null });
    staged = null;

    mocks.receiptCreate.mockResolvedValue({ id: "receipt-a" });
    mocks.receiptUpdate.mockResolvedValue({});
    mocks.accountFindMany.mockResolvedValue([
      { id: "account-one", emailAddress: "one@example.com" },
      { id: "account-two", emailAddress: "two@example.com" },
    ]);
    mocks.storageObjectUpdate.mockResolvedValue({ count: 1 });
    mocks.receiptUpdateMany.mockResolvedValue({ count: 1 });
    mocks.attachmentUpdate.mockResolvedValue({});
    mocks.putMailObject.mockResolvedValue(undefined);
    // Staged rows come back exactly as the staging transaction wrote them.
    mocks.messageFindFirst.mockImplementation(async ({ where, include }) => {
      if (where.status === "READY" && where.providerMessageId) return null;
      if (where.rfcMessageId) return null;
      if (include) return staged;
      return null;
    });
    mocks.tx.messageCreate.mockImplementation(async ({ data }) => {
      staged = {
        id: data.id,
        status: data.status,
        attachments: [],
        storageObjects: [],
      };
    });
    mocks.tx.attachmentCreateMany.mockImplementation(async ({ data }) => {
      staged!.attachments = data.map(
        (row: { id: string; partOrdinal: number }) => ({
          id: row.id,
          partOrdinal: row.partOrdinal,
        }),
      );
    });
    mocks.tx.storageObjectCreateMany.mockImplementation(async ({ data }) => {
      staged!.storageObjects = data.map(
        (
          row: { kind: string; objectKey: string; attachmentId?: string; sha256?: string },
          index: number,
        ) => ({
          id: `object-${index}`,
          kind: row.kind,
          objectKey: row.objectKey,
          attachmentId: row.attachmentId ?? null,
          // The raw original's checksum is fixed when it is staged.
          sha256: row.sha256 ?? null,
        }),
      );
    });
    // The transaction deliberately has no legacy `email` delegate: any write to
    // the removed projection fails the test.
    mocks.transaction.mockImplementation(async (callback) =>
      callback({
        thread: { create: mocks.tx.threadCreate },
        message: {
          create: mocks.tx.messageCreate,
          update: mocks.tx.messageUpdate,
        },
        messageRecipient: { createMany: mocks.tx.recipientCreateMany },
        messageAttachment: { createMany: mocks.tx.attachmentCreateMany },
        storageObject: { createMany: mocks.tx.storageObjectCreateMany },
        mailboxItem: { createMany: mocks.tx.mailboxItemCreateMany },
        // Spam scoring: no correspondence and no marks for the sender.
        contact: { findMany: async () => [] },
        senderReputation: { findMany: async () => [] },
        inboundReceipt: { update: mocks.tx.receiptUpdate },
        // The commit holds the domain's lock and finds it live.
        $executeRaw: async () => 1,
        domain: { count: async () => 1 },
      }),
    );
  });

  it("does not call the provider again for a completed receipt", async () => {
    duplicateReceipt();
    mocks.receiptFindUnique.mockResolvedValue({
      id: "receipt-a",
      providerEventId: "event-a",
      payloadHash: "hash-a",
      status: "completed",
      leaseExpiresAt: null,
      messageId: "message-a",
    });
    const receiving = receivingProvider();

    const result = await ingestInboundEmail(
      ctx, input(receiving, { providerEventId: "event-a", payloadHash: "hash-a" }),
    );

    expect(result).toEqual({ status: "duplicate", messageId: "message-a" });
    expect(receiving.fetchRaw).not.toHaveBeenCalled();
    expect(receiving.acknowledge).toHaveBeenCalledWith(notice);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects a replayed event ID whose payload changed", async () => {
    duplicateReceipt();
    mocks.receiptFindUnique.mockResolvedValue({
      id: "receipt-a",
      providerEventId: "event-a",
      payloadHash: "original-hash",
      status: "completed",
      leaseExpiresAt: null,
      messageId: "message-a",
    });
    const receiving = receivingProvider();

    await expect(
      ingestInboundEmail(
        ctx, input(receiving, {
          providerEventId: "event-a",
          payloadHash: "different-hash",
        }),
      ),
    ).rejects.toThrow("REPLAY_PAYLOAD_MISMATCH");
    expect(receiving.fetchRaw).not.toHaveBeenCalled();
  });

  it("stores the raw email, its HTML and attachment, then commits one message to every managed address", async () => {
    const receiving = receivingProvider();

    const result = await ingestInboundEmail(ctx, input(receiving));

    const messageId = staged!.id;
    expect(result).toEqual({ status: "imported", messageId, mailboxCount: 2 });
    expect(receiving.fetchRaw).toHaveBeenCalledWith(notice);
    expect(mocks.accountFindMany).toHaveBeenCalledWith({
      where: { domainId: "domain-a" },
    });

    expect(mocks.tx.messageCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "INBOUND",
        status: "STAGING",
        provider: "resend",
        providerMessageId: "provider-email-1",
        rfcMessageId: "<message-1@example.net>",
        fromAddress: "Sender <sender@example.net>",
        subject: "Hello",
        textBody: expect.stringMatching(/^Hello\s*$/),
        spfResult: "pass",
        dkimResult: "pass",
        dmarcResult: "pass",
        authResultsSource: "header",
      }),
    });
    expect(mocks.tx.attachmentCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          partOrdinal: 0,
          filename: "figures.pdf",
          declaredContentType: "application/pdf",
          disposition: "ATTACHMENT",
          sizeBytes: BigInt(pdfBytes.byteLength),
          messageId,
        }),
      ],
    });

    const raw = mocks.putMailObject.mock.calls.find(
      ([call]) => call.key === `messages/${messageId}/raw.eml`,
    )?.[0];
    expect(raw).toEqual(
      expect.objectContaining({
        bucket: "bodies",
        contentType: "message/rfc822",
      }),
    );
    expect(Buffer.from(raw.bytes).equals(mimeFixture())).toBe(true);
    expect(mocks.putMailObject).toHaveBeenCalledWith(
      expect.objectContaining({
        bucket: "bodies",
        key: `messages/${messageId}/body.html`,
        contentType: "text/html; charset=utf-8",
      }),
    );
    const attachmentId = staged!.attachments[0].id;
    const stored = mocks.putMailObject.mock.calls.find(
      ([call]) => call.key === `messages/${messageId}/attachments/${attachmentId}`,
    )?.[0];
    expect(stored.bucket).toBe("attachments");
    expect(Buffer.from(stored.bytes).equals(pdfBytes)).toBe(true);
    expect(scanner.scan).toHaveBeenCalledTimes(1);
    expect(mocks.attachmentUpdate).toHaveBeenCalledWith({
      where: { id: attachmentId },
      data: expect.objectContaining({
        detectedContentType: "application/pdf",
        sha256: sha256(pdfBytes),
        scanStatus: "CLEAN",
      }),
    });
    expect(mocks.storageObjectUpdate).toHaveBeenCalledWith({
      where: { id: "object-0", state: { notIn: ["DELETE_PENDING", "DELETED"] } },
      data: expect.objectContaining({
        state: "AVAILABLE",
        sha256: sha256(mimeFixture()),
      }),
    });

    // Push is staged by the commit, never sent from the webhook.
    expect(mocks.enqueueJob).toHaveBeenCalledWith(
      expect.anything(),
      ctx,
      expect.objectContaining({
        type: "push.notify_new_mail",
        idempotencyKey: `push-new-mail:${messageId}`,
      }),
    );
    expect(mocks.tx.mailboxItemCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          messageId,
          accountId: "account-one",
          folder: "INBOX",
          isRead: false,
        }),
        expect.objectContaining({
          messageId,
          accountId: "account-two",
          folder: "INBOX",
          isRead: false,
        }),
      ],
      skipDuplicates: true,
    });
    expect(mocks.tx.messageUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "READY" }),
      }),
    );
    const completion = mocks.tx.receiptUpdate.mock.calls.find(
      ([call]) => call.data.status === "completed",
    )?.[0];
    expect(completion?.data).toEqual(
      expect.objectContaining({ status: "completed", messageId }),
    );
    expect(completion?.data).not.toHaveProperty("emailId");
    expect(mocks.appendAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      ctx,
      expect.objectContaining({
        action: "mail.receive",
        targetType: "message",
        targetId: messageId,
        safeMetadata: expect.objectContaining({
          provider: "resend",
          mailboxCount: 2,
          attachmentCount: 1,
        }),
      }),
    );

    // Every object is stored before the message becomes visible, and the
    // provider is told only after the commit.
    const lastPut = Math.max(...mocks.putMailObject.mock.invocationCallOrder);
    const commit = mocks.tx.mailboxItemCreateMany.mock.invocationCallOrder[0];
    expect(lastPut).toBeLessThan(commit);
    expect(receiving.acknowledge.mock.invocationCallOrder[0]).toBeGreaterThan(
      commit,
    );
  });

  it("trusts only a topmost Authentication-Results header from the provider's servers", async () => {
    const forged = rawEmail({
      bytes: new Uint8Array(
        mimeFixture([
          "attacker.example; spf=pass; dkim=pass; dmarc=pass",
          "amazonses.com; spf=fail; dkim=fail; dmarc=fail",
        ]),
      ),
    });

    await ingestInboundEmail(ctx, input(receivingProvider(forged)));

    expect(mocks.tx.messageCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        spfResult: null,
        dkimResult: null,
        dmarcResult: null,
        authResultsSource: null,
      }),
    });
  });

  it("prefers the provider's own verdict over headers", async () => {
    const withVerdict = rawEmail({
      verdict: { spf: "softfail", dkim: "pass", dmarc: "none" },
    });

    await ingestInboundEmail(ctx, input(receivingProvider(withVerdict)));

    expect(mocks.tx.messageCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        spfResult: "softfail",
        dkimResult: "pass",
        dmarcResult: "none",
        authResultsSource: "provider",
      }),
    });
  });

  it("keeps an unmatched receipt for later reconciliation", async () => {
    mocks.accountFindMany.mockResolvedValue([]);

    const result = await ingestInboundEmail(ctx, input(receivingProvider()));

    expect(result).toEqual({ status: "unmatched" });
    expect(mocks.receiptUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "unmatched" }),
      }),
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.putMailObject).not.toHaveBeenCalled();
  });

  it("refuses raw bytes for a different provider email", async () => {
    const receiving = receivingProvider(
      rawEmail({ providerMessageId: "provider-email-2" }),
    );

    await expect(ingestInboundEmail(ctx, input(receiving))).rejects.toThrow(
      "PROVIDER_EMAIL_ID_MISMATCH",
    );
    expect(mocks.putMailObject).not.toHaveBeenCalled();
    expect(mocks.receiptUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "failed",
          lastErrorCode: "PROVIDER_EMAIL_ID_MISMATCH",
        }),
      }),
    );
  });

  it("refuses a raw email larger than the provider allows", async () => {
    const receiving = {
      ...receivingProvider(),
      maxRawBytes: 64,
    };

    await expect(ingestInboundEmail(ctx, input(receiving))).rejects.toThrow(
      "RAW_SOURCE_TOO_LARGE",
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.putMailObject).not.toHaveBeenCalled();
  });

  it("records a retryable failure when the provider is unavailable", async () => {
    const receiving = receivingProvider();
    receiving.fetchRaw.mockRejectedValue(new Error("provider unavailable"));

    await expect(ingestInboundEmail(ctx, input(receiving))).rejects.toThrow(
      "provider unavailable",
    );

    expect(mocks.receiptUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "failed",
          lastErrorCode: "INBOUND_PROCESSING_FAILED",
        }),
      }),
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("keeps the provider's error code when the raw email is not ready yet", async () => {
    const receiving = receivingProvider();
    receiving.fetchRaw.mockRejectedValue(
      new MailProviderError("RAW_SOURCE_UNAVAILABLE", true),
    );

    await expect(ingestInboundEmail(ctx, input(receiving))).rejects.toThrow(
      "RAW_SOURCE_UNAVAILABLE",
    );
    expect(mocks.receiptUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "failed",
          lastErrorCode: "RAW_SOURCE_UNAVAILABLE",
        }),
      }),
    );
  });

  it("makes nothing visible when it fails after storing objects", async () => {
    const receiving = receivingProvider();

    await expect(
      ingestInboundEmail(
        ctx, input(receiving, {
          boundaryHooks: {
            afterObjectsStored: () => {
              throw new Error("worker stopped");
            },
          },
        }),
      ),
    ).rejects.toThrow("worker stopped");

    expect(mocks.putMailObject).toHaveBeenCalled();
    expect(mocks.tx.mailboxItemCreateMany).not.toHaveBeenCalled();
    expect(mocks.tx.messageUpdate).not.toHaveBeenCalled();
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
    expect(receiving.acknowledge).not.toHaveBeenCalled();
    expect(mocks.receiptUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "failed" }),
      }),
    );
  });

  it("reuses staged rows on retry, matching attachments by part ordinal", async () => {
    staged = {
      id: "message-staged",
      status: "STAGING",
      attachments: [{ id: "attachment-staged", partOrdinal: 0 }],
      storageObjects: [
        {
          id: "object-raw",
          kind: "RAW_SOURCE",
          objectKey: "messages/message-staged/raw.eml",
          sha256: sha256(mimeFixture()),
        },
        {
          id: "object-html",
          kind: "HTML_BODY",
          objectKey: "messages/message-staged/body.html",
        },
        {
          id: "object-attachment",
          kind: "ATTACHMENT",
          objectKey: "messages/message-staged/attachments/attachment-staged",
          attachmentId: "attachment-staged",
        },
      ],
    };

    const result = await ingestInboundEmail(ctx, input(receivingProvider()));

    expect(result).toEqual({
      status: "imported",
      messageId: "message-staged",
      mailboxCount: 2,
    });
    expect(mocks.tx.messageCreate).not.toHaveBeenCalled();
    const stored = mocks.putMailObject.mock.calls.find(
      ([call]) =>
        call.key === "messages/message-staged/attachments/attachment-staged",
    )?.[0];
    expect(Buffer.from(stored.bytes).equals(pdfBytes)).toBe(true);
  });

  it("refuses a retry whose raw bytes differ from the staged original", async () => {
    staged = {
      id: "message-staged",
      status: "STAGING",
      attachments: [{ id: "attachment-staged", partOrdinal: 0 }],
      storageObjects: [
        {
          id: "object-raw",
          kind: "RAW_SOURCE",
          objectKey: "messages/message-staged/raw.eml",
          sha256: "0".repeat(64),
        },
        {
          id: "object-html",
          kind: "HTML_BODY",
          objectKey: "messages/message-staged/body.html",
        },
      ],
    };

    await expect(
      ingestInboundEmail(ctx, input(receivingProvider())),
    ).rejects.toThrow("RAW_SOURCE_CHANGED");
    expect(mocks.putMailObject).not.toHaveBeenCalled();
    expect(mocks.tx.mailboxItemCreateMany).not.toHaveBeenCalled();
  });
});
