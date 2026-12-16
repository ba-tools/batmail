import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  jobUpsert: vi.fn(),
  outboxUpdateMany: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
  },
}));

import {
  publishOutboxEvent,
  type ClaimedOutboxEvent,
} from "@/platform/jobs/infrastructure/outbox-relay";
import { testContext } from "../support/context";

const ctx = testContext();

const event: ClaimedOutboxEvent = {
  id: "01984d40-67d0-7bd1-bb56-34c144230001",
  topic: "mail",
  eventType: "mail.inbound_receipt.queued",
  aggregateType: "inbound_receipt",
  aggregateId: "01984d40-67d0-7bd1-bb56-34c144230003",
  payload: {
    receiptId: "01984d40-67d0-7bd1-bb56-34c144230003",
  },
  attemptCount: 1,
  maxAttempts: 10,
  correlationId: "01984d40-67d0-7bd1-bb56-34c144230004",
  idempotencyKey:
    "inbound-receipt:01984d40-67d0-7bd1-bb56-34c144230003",
  leaseOwner: "worker-a:outbox",
  leaseExpiresAt: new Date("2026-07-27T13:00:00.000Z"),
};

describe("transactional outbox relay", () => {
  beforeEach(() => {
    mocks.jobUpsert.mockReset();
    mocks.outboxUpdateMany.mockReset();
    mocks.transaction.mockReset();
    mocks.jobUpsert.mockResolvedValue({
      id: "01984d40-67d0-7bd1-bb56-34c144230005",
      status: "PENDING",
    });
    mocks.outboxUpdateMany.mockResolvedValue({ count: 1 });
    mocks.transaction.mockImplementation(async (callback) =>
      callback({
        job: { upsert: mocks.jobUpsert },
        outboxEvent: { updateMany: mocks.outboxUpdateMany },
      }),
    );
  });

  it("creates the idempotent job and publishes in one transaction", async () => {
    const now = new Date("2026-07-27T12:00:00.000Z");
    await publishOutboxEvent(ctx, event, now);

    expect(mocks.jobUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          queue_idempotencyKey: {
            queue: "inbound",
            idempotencyKey:
              "inbound-receipt:01984d40-67d0-7bd1-bb56-34c144230003",
          },
        },
        create: expect.objectContaining({ correlationId: ctx.correlationId }),
      }),
    );
    expect(mocks.outboxUpdateMany).toHaveBeenCalledWith({
      where: {
        id: event.id,
        status: "RUNNING",
        leaseOwner: event.leaseOwner,
      },
      data: {
        status: "PUBLISHED",
        leaseOwner: null,
        leaseExpiresAt: null,
        publishedAt: now,
        lastErrorCategory: null,
        lastErrorCode: null,
      },
    });
  });

  it("rejects unknown event types without opening a transaction", async () => {
    await expect(
      publishOutboxEvent(ctx, {
        ...event,
        eventType: "unknown.event",
      }),
    ).rejects.toThrow("UNKNOWN_OUTBOX_EVENT_TYPE");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
