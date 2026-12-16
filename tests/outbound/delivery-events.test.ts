import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  eventFindUnique: vi.fn(),
  txExecuteRaw: vi.fn(),
  txAttemptFindFirst: vi.fn(),
  txAttemptUpdate: vi.fn(),
  txEventCreate: vi.fn(),
  txEventUpdateMany: vi.fn(),
  txEventFindFirst: vi.fn(),
  txAuditCreateMany: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
    providerMailEvent: { findUnique: mocks.eventFindUnique },
  },
}));

import {
  recordDeliveryEvent,
  reconcileStoredDeliveryEvents,
} from "@/modules/outbound/infrastructure/delivery-events";
import { testContext } from "../support/context";

const ctx = testContext();

const input = {
  domainId: "domain-a",
  provider: "resend" as const,
  event: {
    providerEventId: "event-a",
    providerMessageId: "provider-message-a",
    eventType: "email.delivered",
    status: "DELIVERED" as const,
    occurredAt: new Date("2026-08-25T01:00:00.000Z"),
  },
  payloadHash: "a".repeat(64),
  correlationId: "01984d40-67d0-7bd1-bb56-34c144230001",
};

function txClient() {
  return {
    $executeRaw: mocks.txExecuteRaw,
    deliveryAttempt: {
      findFirst: mocks.txAttemptFindFirst,
      update: mocks.txAttemptUpdate,
    },
    providerMailEvent: {
      // Events waiting for their send, read for their recipients.
      findMany: async () => [],
      create: mocks.txEventCreate,
      updateMany: mocks.txEventUpdateMany,
      findFirst: mocks.txEventFindFirst,
    },
    auditEvent: { createMany: mocks.txAuditCreateMany },
  };
}

describe("outbound delivery events", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.transaction.mockImplementation(async (callback) =>
      callback(txClient()),
    );
    mocks.txEventUpdateMany.mockResolvedValue({ count: 0 });
    mocks.txEventFindFirst.mockResolvedValue({
      eventType: "email.delivered",
      deliveryStatus: "DELIVERED",
    });
  });

  it("serializes provider correlation and advances a matched attempt", async () => {
    mocks.txAttemptFindFirst.mockResolvedValue({
      id: "attempt-a",
      messageId: "message-a",
    });

    await expect(recordDeliveryEvent(ctx, input)).resolves.toEqual({
      duplicate: false,
      matched: true,
    });

    expect(mocks.txExecuteRaw).toHaveBeenCalledTimes(1);
    // The lock key names the provider, so equal ids at two providers differ.
    expect(mocks.txExecuteRaw.mock.calls[0].slice(1)).toEqual([
      "resend:provider-message-a",
    ]);
    expect(mocks.txAttemptFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          provider: "resend",
          providerMessageId: "provider-message-a",
        },
      }),
    );
    expect(mocks.txEventCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        deliveryAttemptId: "attempt-a",
        provider: "resend",
        providerEventId: "event-a",
        providerMessageId: "provider-message-a",
        eventType: "email.delivered",
        deliveryStatus: "DELIVERED",
      }),
    });
    expect(mocks.txAuditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          action: "mail.delivery.update",
          targetId: "message-a",
        }),
      ],
    });
    expect(mocks.txAttemptUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "DELIVERED",
          providerEventType: "email.delivered",
        }),
      }),
    );
  });

  it("durably retains an event that arrives before provider acceptance", async () => {
    mocks.txAttemptFindFirst.mockResolvedValue(null);

    await expect(recordDeliveryEvent(ctx, input)).resolves.toEqual({
      duplicate: false,
      matched: false,
    });

    expect(mocks.txEventCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ deliveryAttemptId: undefined }),
    });
    expect(mocks.txEventUpdateMany).not.toHaveBeenCalled();
    expect(mocks.txAttemptUpdate).not.toHaveBeenCalled();
  });

  it("acknowledges an already-matched duplicate without rewriting state", async () => {
    mocks.transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("duplicate event", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    mocks.eventFindUnique.mockResolvedValue({
      payloadHash: input.payloadHash,
      deliveryAttemptId: "attempt-a",
    });

    await expect(recordDeliveryEvent(ctx, input)).resolves.toEqual({
      duplicate: true,
      matched: true,
    });

    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.txAttemptUpdate).not.toHaveBeenCalled();
  });

  it("matches a stored event for an unmatched duplicate once the attempt exists", async () => {
    mocks.transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("duplicate event", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    mocks.eventFindUnique.mockResolvedValue({
      payloadHash: input.payloadHash,
      deliveryAttemptId: null,
    });
    mocks.txAttemptFindFirst.mockResolvedValue({
      id: "attempt-a",
      messageId: "message-a",
    });
    mocks.txEventUpdateMany.mockResolvedValue({ count: 1 });

    await expect(recordDeliveryEvent(ctx, input)).resolves.toEqual({
      duplicate: true,
      matched: true,
    });
    expect(mocks.eventFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          domainId_provider_providerEventId: {
            domainId: "domain-a",
            provider: "resend",
            providerEventId: "event-a",
          },
        },
      }),
    );
    expect(mocks.txEventCreate).not.toHaveBeenCalled();
    expect(mocks.txAttemptUpdate).toHaveBeenCalledTimes(1);
  });

  it("refuses a replayed event ID whose payload changed", async () => {
    mocks.transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("duplicate event", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    mocks.eventFindUnique.mockResolvedValue({
      payloadHash: "b".repeat(64),
      deliveryAttemptId: "attempt-a",
    });

    await expect(recordDeliveryEvent(ctx, input)).rejects.toThrow(
      "REPLAY_PAYLOAD_MISMATCH",
    );
    expect(mocks.txAttemptUpdate).not.toHaveBeenCalled();
  });
});

describe("stored delivery event reconciliation", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.txEventUpdateMany.mockResolvedValue({ count: 2 });
  });

  it("attaches early events by provider and message id and applies the newest stored status", async () => {
    mocks.txEventFindFirst.mockResolvedValue({
      eventType: "email.bounced",
      deliveryStatus: "BOUNCED",
    });
    const now = new Date("2026-08-25T02:00:00.000Z");

    await expect(
      reconcileStoredDeliveryEvents(txClient() as never, ctx, {
        provider: "resend",
        deliveryAttemptId: "attempt-a",
        providerMessageId: "provider-message-a",
        now,
      }),
    ).resolves.toEqual({ attached: 2, status: "BOUNCED" });

    expect(mocks.txEventUpdateMany).toHaveBeenCalledWith({
      where: {
        provider: "resend",
        providerMessageId: "provider-message-a",
        deliveryAttemptId: null,
      },
      data: { deliveryAttemptId: "attempt-a" },
    });
    expect(mocks.txEventFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          deliveryAttemptId: "attempt-a",
          deliveryStatus: { not: null },
        },
      }),
    );
    expect(mocks.txAttemptUpdate).toHaveBeenCalledWith({
      where: { id: "attempt-a" },
      data: {
        status: "BOUNCED",
        providerEventType: "email.bounced",
        reconciledAt: now,
        completedAt: now,
        lastErrorCode: null,
      },
    });
  });

  it("leaves a delayed attempt open", async () => {
    mocks.txEventFindFirst.mockResolvedValue({
      eventType: "email.delivery_delayed",
      deliveryStatus: "DELAYED",
    });

    await reconcileStoredDeliveryEvents(txClient() as never, ctx, {
      provider: "resend",
      deliveryAttemptId: "attempt-a",
      providerMessageId: "provider-message-a",
    });

    expect(mocks.txAttemptUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "DELAYED",
          completedAt: undefined,
        }),
      }),
    );
  });

  it("changes nothing when no event carries a status", async () => {
    mocks.txEventFindFirst.mockResolvedValue(null);

    await expect(
      reconcileStoredDeliveryEvents(txClient() as never, ctx, {
        provider: "resend",
        deliveryAttemptId: "attempt-a",
        providerMessageId: "provider-message-a",
      }),
    ).resolves.toEqual({ attached: 2, status: null });
    expect(mocks.txAttemptUpdate).not.toHaveBeenCalled();
  });
});
