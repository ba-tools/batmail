import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  attemptFindFirst: vi.fn(),
  attemptUpdate: vi.fn(),
  attemptUpdateMany: vi.fn(),
  transaction: vi.fn(),
  txExecuteRaw: vi.fn(),
  txAttemptUpdate: vi.fn(),
  txAttemptUpdateMany: vi.fn(),
  txAttemptFindFirst: vi.fn(),
  txMessageUpdate: vi.fn(),
  txProviderEventUpdateMany: vi.fn(),
  txProviderEventFindFirst: vi.fn(),
  txAuditCreateMany: vi.fn(),
  readMailObject: vi.fn(),
  providerSend: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    deliveryAttempt: {
      findFirst: mocks.attemptFindFirst,
      update: mocks.attemptUpdate,
      updateMany: mocks.attemptUpdateMany,
    },
    $transaction: mocks.transaction,
  },
}));

vi.mock("@/platform/storage/mail-objects", () => ({
  readMailObject: mocks.readMailObject,
}));

import { deliverAttempt } from "@/modules/outbound/infrastructure/deliver-attempt";
import {
  ProviderSendError,
  type SendingProvider,
} from "@/platform/email-providers/capabilities";
import { testContext } from "../support/context";

const ctx = testContext();

const now = new Date("2026-07-27T12:00:00.000Z");
const attempt = {
  id: "attempt-a",
  provider: "resend",
  connectionId: "connection-a",
  status: "QUEUED",
  providerIdempotencyKey: "batmail-attempt-a",
  startedAt: null,
  message: {
    id: "message-a",
    sendingAccountId: "account-a",
    clientIdempotencyKey: "client-a",
    fromAddress: "owner@example.com",
    fromName: "Owner",
    subject: "Durable",
    textBody: "Body",
    headers: { "Message-ID": "<message-a@example.com>" },
    createdAt: now,
    recipients: [
      { type: "TO", address: "person@example.net", ordinal: 0 },
    ],
    storageObjects: [],
    attachments: [],
    sendingAccount: {
      id: "account-a",
      domainId: "domain-a",
      domain: { id: "domain-a" },
    },
  },
};

const RESEND_WINDOW_MS = 24 * 60 * 60 * 1000;

function sendingProvider(
  idempotencyWindowMs = RESEND_WINDOW_MS,
): SendingProvider {
  return {
    provider: "resend",
    idempotencyWindowMs,
    send: mocks.providerSend,
    lookUp: vi.fn(),
  };
}

describe("durable outbound delivery", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.attemptFindFirst.mockResolvedValue(attempt);
    mocks.attemptUpdate.mockResolvedValue(attempt);
    mocks.attemptUpdateMany.mockResolvedValue({ count: 1 });
    mocks.txAttemptUpdateMany.mockResolvedValue({ count: 1 });
    mocks.providerSend.mockResolvedValue({
      providerMessageId: "provider-message-a",
    });
    mocks.transaction.mockImplementation(async (callback) =>
      callback({
        $executeRaw: mocks.txExecuteRaw,
        deliveryAttempt: {
          update: mocks.txAttemptUpdate,
          // The send-time guard starts the try; acceptance records it.
          updateMany: mocks.txAttemptUpdateMany,
          findFirst: mocks.txAttemptFindFirst,
        },
        // The sending domain is in use.
        domain: { findFirst: vi.fn(async () => ({ lifecycle: "ACTIVE" })) },
        message: { update: mocks.txMessageUpdate },
        providerMailEvent: {
          // Events waiting for their send, read for their recipients.
          findMany: vi.fn(async () => []),
          updateMany: mocks.txProviderEventUpdateMany,
          findFirst: mocks.txProviderEventFindFirst,
        },
        auditEvent: { createMany: mocks.txAuditCreateMany },
      }),
    );
    mocks.txProviderEventUpdateMany.mockResolvedValue({ count: 0 });
    mocks.txProviderEventFindFirst.mockResolvedValue(null);
  });

  it("uses one stable provider idempotency key and records acceptance", async () => {
    await deliverAttempt(ctx, {
      deliveryAttemptId: "attempt-a",
      sending: sendingProvider(),
      now,
    });

    expect(mocks.providerSend).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "Owner <owner@example.com>",
        to: ["person@example.net"],
        cc: [],
        subject: "Durable",
        text: "Body",
        headers: { "Message-ID": "<message-a@example.com>" },
        attachments: [],
      }),
      "batmail-attempt-a",
    );
    // The first lock is the domain's, for the send-time guard.
    expect(mocks.txExecuteRaw.mock.calls[0].slice(1)).toEqual([
      "domain-switch:domain-a",
    ]);
    expect(mocks.txExecuteRaw.mock.calls[1].slice(1)).toEqual([
      "resend:provider-message-a",
    ]);
    expect(mocks.txAttemptUpdateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        // Only while the attempt is still being sent.
        where: { id: "attempt-a", status: { in: ["QUEUED", "SENDING"] } },
        data: expect.objectContaining({
          status: "ACCEPTED",
          providerMessageId: "provider-message-a",
        }),
      }),
    );
    // Acceptance lands on the canonical message only (no legacy projection).
    expect(mocks.txMessageUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "message-a" }),
        data: expect.objectContaining({
          providerMessageId: "provider-message-a",
        }),
      }),
    );
  });

  it("attaches an early delivery webhook and records its final state", async () => {
    mocks.txProviderEventUpdateMany.mockResolvedValue({ count: 2 });
    mocks.txProviderEventFindFirst.mockResolvedValue({
      eventType: "email.delivered",
      deliveryStatus: "DELIVERED",
    });

    await deliverAttempt(ctx, {
      deliveryAttemptId: "attempt-a",
      sending: sendingProvider(),
      now,
    });

    expect(mocks.txProviderEventUpdateMany).toHaveBeenCalledWith({
      where: {
        provider: "resend",
        providerMessageId: "provider-message-a",
        deliveryAttemptId: null,
      },
      data: { deliveryAttemptId: "attempt-a" },
    });
    expect(mocks.txAttemptUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "DELIVERED",
          providerEventType: "email.delivered",
        }),
      }),
    );
  });

  it("never resends after an ambiguous outcome: the attempt waits for review", async () => {
    mocks.providerSend.mockRejectedValue(new Error("socket closed"));

    await expect(
      deliverAttempt(ctx, {
        deliveryAttemptId: "attempt-a",
        sending: sendingProvider(),
        now,
      }),
    ).rejects.toMatchObject({
      // Permanent for the job queue: it is not scheduled again.
      category: "PERMANENT",
      code: "PROVIDER_OUTCOME_AMBIGUOUS",
    });
    expect(mocks.attemptUpdateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: {
          status: "UNKNOWN_REQUIRES_REVIEW",
          lastErrorCode: "PROVIDER_OUTCOME_AMBIGUOUS",
          completedAt: now,
        },
      }),
    );
  });

  it.each(["UNKNOWN_REQUIRES_REVIEW", "FAILED", "CANCELLED"])(
    "never calls the provider for an attempt that ended as %s",
    async (status) => {
      const sending = sendingProvider();
      mocks.attemptFindFirst.mockResolvedValue({
        ...(await mocks.attemptFindFirst()),
        status,
      });
      await expect(
        deliverAttempt(ctx, {
          deliveryAttemptId: "attempt-a",
          sending,
          now,
        }),
      ).rejects.toMatchObject({ category: "PERMANENT", code: "DELIVERY_ATTEMPT_ENDED" });
      expect(mocks.providerSend).not.toHaveBeenCalled();
    },
  );

  it("fails closed instead of resending beyond the provider's idempotency window", async () => {
    mocks.attemptFindFirst.mockResolvedValue({
      ...attempt,
      status: "SENDING",
      startedAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
    });

    await expect(
      deliverAttempt(ctx, {
        deliveryAttemptId: "attempt-a",
        sending: sendingProvider(),
        now,
      }),
    ).rejects.toMatchObject({
      category: "PERMANENT",
      code: "IDEMPOTENCY_WINDOW_EXPIRED",
    });
    expect(mocks.providerSend).not.toHaveBeenCalled();
    expect(mocks.attemptUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "UNKNOWN_REQUIRES_REVIEW",
        }),
      }),
    );
  });

  it("recovers a kill after reservation without reaching the provider", async () => {
    await expect(
      deliverAttempt(ctx, {
        deliveryAttemptId: "attempt-a",
        sending: sendingProvider(),
        now,
        boundaryHooks: {
          afterReservationStarted() {
            throw new Error("simulated process termination");
          },
        },
      }),
    ).rejects.toThrow("simulated process termination");
    expect(mocks.providerSend).not.toHaveBeenCalled();
  });

  it("recovers a kill after provider acceptance with the same key", async () => {
    await expect(
      deliverAttempt(ctx, {
        deliveryAttemptId: "attempt-a",
        sending: sendingProvider(),
        now,
        boundaryHooks: {
          afterProviderAccepted() {
            throw new Error("simulated process termination");
          },
        },
      }),
    ).rejects.toThrow("simulated process termination");

    await deliverAttempt(ctx, {
      deliveryAttemptId: "attempt-a",
      sending: sendingProvider(),
      now,
    });
    expect(mocks.providerSend).toHaveBeenCalledTimes(2);
    expect(
      mocks.providerSend.mock.calls.map((call) => call[1]),
    ).toEqual([
      "batmail-attempt-a",
      "batmail-attempt-a",
    ]);
  });

  it("treats a kill after the acceptance commit as complete on restart", async () => {
    await expect(
      deliverAttempt(ctx, {
        deliveryAttemptId: "attempt-a",
        sending: sendingProvider(),
        now,
        boundaryHooks: {
          afterAcceptanceCommitted() {
            throw new Error("simulated process termination");
          },
        },
      }),
    ).rejects.toThrow("simulated process termination");

    mocks.attemptFindFirst.mockResolvedValue({
      ...attempt,
      status: "ACCEPTED",
    });
    await deliverAttempt(ctx, {
      deliveryAttemptId: "attempt-a",
      sending: sendingProvider(),
      now,
    });
    expect(mocks.providerSend).toHaveBeenCalledTimes(1);
  });

  it("uses the sending provider's own idempotency window", async () => {
    mocks.attemptFindFirst.mockResolvedValue({
      ...attempt,
      status: "SENDING",
      startedAt: new Date(now.getTime() - 60 * 60 * 1000),
    });

    await expect(
      deliverAttempt(ctx, {
        deliveryAttemptId: "attempt-a",
        sending: sendingProvider(60 * 60 * 1000),
        now,
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_WINDOW_EXPIRED" });
    expect(mocks.providerSend).not.toHaveBeenCalled();
  });

  it("records a permanent provider refusal as failed", async () => {
    mocks.providerSend.mockRejectedValue(
      new ProviderSendError("PERMANENT", "validation_error"),
    );

    await expect(
      deliverAttempt(ctx, {
        deliveryAttemptId: "attempt-a",
        sending: sendingProvider(),
        now,
      }),
    ).rejects.toMatchObject({ category: "PERMANENT", code: "validation_error" });
    expect(mocks.attemptUpdateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: {
          status: "FAILED",
          lastErrorCode: "validation_error",
          completedAt: now,
        },
      }),
    );
    // Only the send-time guard's transaction; nothing is recorded as accepted.
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("records nothing more when another worker already recorded the acceptance", async () => {
    // The send-time guard starts the try; by the acceptance, it is taken.
    mocks.txAttemptUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await deliverAttempt(ctx, { deliveryAttemptId: "attempt-a", sending: sendingProvider(), now });
    expect(mocks.txMessageUpdate).not.toHaveBeenCalled();
    expect(mocks.txAuditCreateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["ACCEPTED", undefined],
    ["UNKNOWN_REQUIRES_REVIEW", "DELIVERY_ATTEMPT_ENDED"],
  ])("never calls the provider when the attempt became %s since it was read", async (status, code) => {
    mocks.txAttemptUpdateMany.mockResolvedValueOnce({ count: 0 });
    mocks.txAttemptFindFirst.mockResolvedValueOnce({ status });
    const delivery = deliverAttempt(ctx, { deliveryAttemptId: "attempt-a", sending: sendingProvider(), now });
    if (code) await expect(delivery).rejects.toMatchObject({ category: "PERMANENT", code });
    else await expect(delivery).resolves.toBeUndefined();
    expect(mocks.providerSend).not.toHaveBeenCalled();
  });

  it("never sends through a provider other than the attempt's", async () => {
    await expect(
      deliverAttempt(ctx, {
        deliveryAttemptId: "attempt-a",
        sending: { ...sendingProvider(), provider: "ses" },
        now,
      }),
    ).rejects.toMatchObject({ code: "SENDING_PROVIDER_MISMATCH" });
    expect(mocks.providerSend).not.toHaveBeenCalled();
    expect(mocks.attemptUpdateMany).not.toHaveBeenCalled();
  });
});
