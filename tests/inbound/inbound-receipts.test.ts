import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";

const mocks = vi.hoisted(() => ({
  receiptCreate: vi.fn(),
  receiptFindUnique: vi.fn(),
  receiptUpdateMany: vi.fn(),
  receiptUpdate: vi.fn(),
  transactionReceiptUpdate: vi.fn(),
  auditCreateMany: vi.fn(),
  outboxUpsert: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    inboundReceipt: {
      create: mocks.receiptCreate,
      findUnique: mocks.receiptFindUnique,
      updateMany: mocks.receiptUpdateMany,
      update: mocks.receiptUpdate,
    },
    outboxEvent: {
      upsert: mocks.outboxUpsert,
    },
    $transaction: mocks.transaction,
  },
}));

import {
  claimReceipt,
  recordWebhookReceipt,
} from "@/modules/inbound/infrastructure/inbound-receipts";
import { testContext } from "../support/context";

const ctx = testContext();

const uniqueError = () =>
  new Prisma.PrismaClientKnownRequestError("duplicate receipt", {
    code: "P2002",
    clientVersion: "test",
  });

const webhookIdentity = {
  domainId: "domain-a",
  connectionId: "connection-a",
  provider: "resend" as const,
  providerMessageId: "provider-email-1",
  providerEventId: "event-a",
  payloadHash: "hash-a",
  correlationId: "01984d40-67d0-7bd1-bb56-34c144230001",
};

describe("inbound webhook receipts", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.receiptCreate.mockResolvedValue({ id: "receipt-a" });
    mocks.transactionReceiptUpdate.mockResolvedValue({ id: "receipt-a" });
    mocks.transaction.mockImplementation(async (callback) =>
      callback({
        inboundReceipt: {
          create: mocks.receiptCreate,
          update: mocks.transactionReceiptUpdate,
        },
        auditEvent: { createMany: mocks.auditCreateMany },
        outboxEvent: { upsert: mocks.outboxUpsert },
        // The domain's shared lock and live check.
        $executeRaw: vi.fn(async () => 0),
        domain: { count: vi.fn(async () => 1) },
      }),
    );
    mocks.receiptUpdate.mockResolvedValue({ id: "receipt-a" });
    mocks.outboxUpsert.mockResolvedValue({
      id: "outbox-a",
      status: "PENDING",
    });
  });

  it("queues only content-free identifiers for a verified webhook", async () => {
    const result = await recordWebhookReceipt(ctx, {
      domainId: "domain-a",
      connectionId: "connection-a",
      provider: "resend",
      providerMessageId: "provider-email-1",
      providerEventId: "event-a",
      payloadHash: "hash-a",
      correlationId: "01984d40-67d0-7bd1-bb56-34c144230001",
    });

    expect(result).toEqual({ status: "queued", receiptId: "receipt-a" });
    expect(mocks.receiptCreate).toHaveBeenCalledWith({
      data: {
        domainId: "domain-a",
        connectionId: "connection-a",
        provider: "resend",
        providerEmailId: "provider-email-1",
        providerEventId: "event-a",
        payloadHash: "hash-a",
        source: "webhook",
        status: "pending",
        attemptCount: 0,
      },
      select: { id: true },
    });
    expect(mocks.outboxUpsert).toHaveBeenCalledWith({
      where: {
        topic_idempotencyKey: {
          topic: "mail",
          idempotencyKey: "inbound-receipt:receipt-a",
        },
      },
      update: {},
      create: {
        topic: "mail",
        eventType: "mail.inbound_receipt.queued",
        aggregateType: "inbound_receipt",
        aggregateId: "receipt-a",
        payload: { receiptId: "receipt-a" },
        correlationId: ctx.correlationId,
        idempotencyKey: "inbound-receipt:receipt-a",
      },
      select: { id: true, status: true },
    });
  });

  it("rejects a replayed event ID whose signed payload changed", async () => {
    const uniqueError = new Prisma.PrismaClientKnownRequestError(
      "duplicate receipt",
      {
        code: "P2002",
        clientVersion: "test",
      },
    );
    mocks.receiptCreate.mockRejectedValue(uniqueError);
    mocks.receiptFindUnique.mockResolvedValue({
      id: "receipt-a",
      providerEventId: "event-a",
      payloadHash: "original-hash",
    });

    await expect(
      recordWebhookReceipt(ctx, {
        domainId: "domain-a",
        connectionId: "connection-a",
        provider: "resend",
        providerMessageId: "provider-email-1",
        providerEventId: "event-a",
        payloadHash: "different-hash",
        correlationId: "01984d40-67d0-7bd1-bb56-34c144230001",
      }),
    ).rejects.toThrow("REPLAY_PAYLOAD_MISMATCH");
  });

  it("writes the receipt's audit event in the same transaction", async () => {
    await recordWebhookReceipt(ctx, webhookIdentity);

    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          action: "inbound_receipt.queue",
          targetType: "inbound_receipt",
          targetId: "receipt-a",
        }),
      ],
    });
  });

  it("re-queues a known email that has not completed", async () => {
    mocks.receiptCreate.mockRejectedValue(uniqueError());
    mocks.receiptFindUnique.mockResolvedValue({
      id: "receipt-a",
      providerEventId: "event-a",
      payloadHash: "hash-a",
      status: "failed",
      messageId: null,
    });

    await expect(recordWebhookReceipt(ctx, webhookIdentity)).resolves.toEqual({
      status: "duplicate",
      receiptId: "receipt-a",
    });
    expect(mocks.receiptFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          provider_providerEmailId: {
            provider: "resend",
            providerEmailId: "provider-email-1",
          },
        },
      }),
    );
    expect(mocks.outboxUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          topic_idempotencyKey: {
            topic: "mail",
            idempotencyKey: "inbound-receipt:receipt-a",
          },
        },
      }),
    );
  });

  it("acknowledges a completed duplicate without queueing it again", async () => {
    mocks.receiptCreate.mockRejectedValue(uniqueError());
    mocks.receiptFindUnique.mockResolvedValue({
      id: "receipt-a",
      providerEventId: "event-a",
      payloadHash: "hash-a",
      status: "completed",
      messageId: "message-a",
    });

    await expect(recordWebhookReceipt(ctx, webhookIdentity)).resolves.toEqual({
      status: "duplicate",
      receiptId: "receipt-a",
    });
    expect(mocks.outboxUpsert).not.toHaveBeenCalled();
  });

  it("refuses one signed event ID presented for a different email", async () => {
    mocks.receiptCreate.mockRejectedValue(uniqueError());
    mocks.receiptFindUnique.mockResolvedValue(null);

    await expect(recordWebhookReceipt(ctx, webhookIdentity)).rejects.toThrow(
      "PROVIDER_EVENT_CONFLICT",
    );
    expect(mocks.outboxUpsert).not.toHaveBeenCalled();
  });
});

describe("inbound receipt claims", () => {
  const claimIdentity = {
    domainId: "domain-a",
    connectionId: "connection-a",
    provider: "resend" as const,
    providerMessageId: "provider-email-1",
    source: "reconciliation" as const,
  };

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
  });

  it("creates a processing receipt with a lease for catch-up", async () => {
    mocks.receiptCreate.mockResolvedValue({ id: "receipt-a" });

    await expect(claimReceipt(ctx, claimIdentity)).resolves.toEqual({
      status: "claimed",
      receiptId: "receipt-a",
      messageId: null,
    });
    expect(mocks.receiptCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        connectionId: "connection-a",
        provider: "resend",
        providerEmailId: "provider-email-1",
        source: "reconciliation",
        status: "processing",
        attemptCount: 1,
        leaseExpiresAt: expect.any(Date),
      }),
      select: { id: true },
    });
  });

  it("reports an already completed email as a duplicate", async () => {
    mocks.receiptCreate.mockRejectedValue(uniqueError());
    mocks.receiptFindUnique.mockResolvedValue({
      id: "receipt-a",
      providerEventId: null,
      payloadHash: null,
      status: "completed",
      messageId: "message-a",
    });

    await expect(claimReceipt(ctx, claimIdentity)).resolves.toEqual({
      status: "duplicate",
      receiptId: "receipt-a",
      messageId: "message-a",
    });
    expect(mocks.receiptUpdateMany).not.toHaveBeenCalled();
  });

  it("takes over only a pending, failed, unmatched or expired receipt", async () => {
    mocks.receiptCreate.mockRejectedValue(uniqueError());
    mocks.receiptFindUnique.mockResolvedValue({
      id: "receipt-a",
      providerEventId: null,
      payloadHash: null,
      status: "processing",
      messageId: null,
    });
    mocks.receiptUpdateMany.mockResolvedValue({ count: 0 });

    await expect(claimReceipt(ctx, claimIdentity)).rejects.toThrow(
      "INGESTION_ALREADY_PROCESSING",
    );
    expect(mocks.receiptUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "receipt-a",
        OR: [
          { status: { in: ["pending", "failed", "unmatched"] } },
          { leaseExpiresAt: { lt: expect.any(Date) } },
        ],
      },
      data: expect.objectContaining({
        status: "processing",
        attemptCount: { increment: 1 },
      }),
    });
  });
});
