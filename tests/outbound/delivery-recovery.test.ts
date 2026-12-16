import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  attemptFindFirst: vi.fn(),
  eventFindMany: vi.fn(),
  jobFindMany: vi.fn(),
  transaction: vi.fn(),
  txAttemptFindFirst: vi.fn(),
  txAttemptUpdate: vi.fn(),
  txMessageUpdate: vi.fn(),
  txJobUpdateMany: vi.fn(),
  txAuditCreateMany: vi.fn(),
  lockDeliveryCorrelation: vi.fn(),
  reconcileStoredDeliveryEvents: vi.fn(),
  lookUp: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    deliveryAttempt: { findFirst: mocks.attemptFindFirst },
    providerMailEvent: { findMany: mocks.eventFindMany },
    job: { findMany: mocks.jobFindMany },
    $transaction: mocks.transaction,
  },
}));

vi.mock("@/modules/outbound/infrastructure/delivery-events", () => ({
  lockDeliveryCorrelation: mocks.lockDeliveryCorrelation,
  reconcileStoredDeliveryEvents: mocks.reconcileStoredDeliveryEvents,
}));

import type {
  ProviderSendRecord,
  SendingProvider,
} from "@/platform/email-providers/capabilities";
import {
  inspectOutboundDeliveryRecovery,
  recoverOutboundDelivery,
} from "@/modules/outbound/infrastructure/delivery-recovery";
import { testContext } from "../support/context";

const ctx = testContext();

const startedAt = new Date("2026-08-25T01:00:00.000Z");
const attempt = {
  id: "attempt-a",
  provider: "resend",
  status: "SENDING",
  providerMessageId: null,
  startedAt,
  createdAt: startedAt,
  message: {
    id: "message-a",
    sendingAccountId: "account-a",
    clientIdempotencyKey: "client-a",
    fromAddress: "sender@example.com",
    subject: "Expected subject",
    textBody: "Sensitive body",
    createdAt: startedAt,
    sendingAccount: { id: "account-a", domainId: "domain-a" },
    recipients: [
      { type: "TO", address: "person@example.net", ordinal: 0 },
      { type: "REPLY_TO", address: "reply@example.com", ordinal: 0 },
    ],
    attachments: [],
    storageObjects: [],
  },
};

const input = {
  deliveryAttemptId: "attempt-a",
  providerMessageId: "provider-message-a",
  sending: {
    provider: "resend",
    idempotencyWindowMs: 24 * 60 * 60 * 1000,
    send: vi.fn(),
    lookUp: mocks.lookUp,
  } satisfies SendingProvider,
};

function providerRecord(overrides: Partial<ProviderSendRecord> = {}) {
  return {
    providerMessageId: "provider-message-a",
    createdAt: new Date("2026-08-25T01:00:01.000Z"),
    from: "Sender <sender@example.com>",
    to: ["person@example.net"],
    cc: [],
    bcc: [],
    replyTo: ["reply@example.com"],
    subject: "Expected subject",
    lastEvent: "delivered",
    ...overrides,
  } satisfies ProviderSendRecord;
}

describe("outbound delivery recovery", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.attemptFindFirst.mockResolvedValue(attempt);
    mocks.eventFindMany.mockResolvedValue([
      { eventType: "email.sent", occurredAt: startedAt },
      { eventType: "email.delivered", occurredAt: startedAt },
    ]);
    mocks.lookUp.mockResolvedValue(providerRecord());
    mocks.jobFindMany.mockResolvedValue([{ id: "job-a", status: "DEAD_LETTER" }]);
    mocks.txAttemptFindFirst.mockResolvedValue({
      status: "SENDING",
      providerMessageId: null,
    });
    mocks.reconcileStoredDeliveryEvents.mockResolvedValue({
      attached: 2,
      status: "DELIVERED",
    });
    mocks.transaction.mockImplementation(async (callback) =>
      callback({
        deliveryAttempt: {
          findFirst: mocks.txAttemptFindFirst,
          update: mocks.txAttemptUpdate,
        },
        message: { update: mocks.txMessageUpdate },
        job: { updateMany: mocks.txJobUpdateMany },
        auditEvent: { createMany: mocks.txAuditCreateMany },
      }),
    );
  });

  it("verifies signed and provider evidence without exposing message content", async () => {
    await expect(inspectOutboundDeliveryRecovery(ctx, input)).resolves.toMatchObject({
      storedEventCount: 2,
      latestStoredEvent: "email.delivered",
      providerLastEvent: "delivered",
    });
    expect(mocks.lookUp).toHaveBeenCalledWith("provider-message-a");
    expect(mocks.eventFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          provider: "resend",
          providerMessageId: "provider-message-a",
        }),
      }),
    );
  });

  it("needs a stored signed event before asking the provider", async () => {
    mocks.eventFindMany.mockResolvedValue([]);

    await expect(inspectOutboundDeliveryRecovery(ctx, input)).rejects.toMatchObject({
      code: "SIGNED_PROVIDER_EVENT_NOT_FOUND",
    });
    expect(mocks.lookUp).not.toHaveBeenCalled();
  });

  it("needs a live provider record for the message", async () => {
    mocks.lookUp.mockResolvedValue(null);
    await expect(inspectOutboundDeliveryRecovery(ctx, input)).rejects.toMatchObject({
      code: "PROVIDER_EMAIL_LOOKUP_FAILED",
    });

    mocks.lookUp.mockRejectedValue(new Error("provider down"));
    await expect(inspectOutboundDeliveryRecovery(ctx, input)).rejects.toMatchObject({
      code: "PROVIDER_EMAIL_LOOKUP_FAILED",
    });
  });

  it("refuses a sending provider other than the attempt's", async () => {
    mocks.attemptFindFirst.mockResolvedValue({ ...attempt, provider: "ses" });

    await expect(inspectOutboundDeliveryRecovery(ctx, input)).rejects.toMatchObject({
      code: "SENDING_PROVIDER_MISMATCH",
    });
    expect(mocks.lookUp).not.toHaveBeenCalled();
  });

  it("rejects a provider record created far from the attempt", async () => {
    mocks.lookUp.mockResolvedValue(
      providerRecord({ createdAt: new Date("2026-08-25T03:00:00.000Z") }),
    );

    await expect(inspectOutboundDeliveryRecovery(ctx, input)).rejects.toMatchObject({
      code: "PROVIDER_TIMESTAMP_MISMATCH",
    });
  });

  it("rejects provider evidence with a different subject", async () => {
    mocks.lookUp.mockResolvedValue(providerRecord({ subject: "Other" }));

    await expect(inspectOutboundDeliveryRecovery(ctx, input)).rejects.toMatchObject({
      code: "PROVIDER_EMAIL_IDENTITY_MISMATCH",
    });
  });

  it("rejects provider evidence for a different recipient", async () => {
    mocks.lookUp.mockResolvedValue(
      providerRecord({ from: "sender@example.com", to: ["other@example.net"] }),
    );

    await expect(inspectOutboundDeliveryRecovery(ctx, input)).rejects.toMatchObject({
      code: "PROVIDER_EMAIL_IDENTITY_MISMATCH",
    });
  });

  it("refuses recovery while a delivery job can still call the provider", async () => {
    mocks.jobFindMany.mockResolvedValue([
      { id: "job-a", status: "RETRY_SCHEDULED" },
    ]);

    await expect(
      recoverOutboundDelivery(ctx, {
        ...input,
      }),
    ).rejects.toMatchObject({ code: "DELIVERY_JOB_ACTIVE" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("repairs canonical state, events, job, and audit atomically", async () => {
    await expect(
      recoverOutboundDelivery(ctx, {
        ...input,
        now: new Date("2026-08-25T02:00:00.000Z"),
      }),
    ).resolves.toEqual({
      status: "DELIVERED",
      attachedEventCount: 2,
      jobCount: 1,
    });

    expect(mocks.txMessageUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "message-a" }),
        data: expect.objectContaining({ providerMessageId: expect.any(String) }),
      }),
    );
    expect(mocks.txJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "SUCCEEDED" }) }),
    );
    expect(mocks.lockDeliveryCorrelation).toHaveBeenCalledWith(
      expect.anything(),
      "resend",
      "provider-message-a",
    );
    expect(mocks.reconcileStoredDeliveryEvents).toHaveBeenCalledWith(
      expect.anything(),
      ctx,
      expect.objectContaining({
        provider: "resend",
        deliveryAttemptId: "attempt-a",
        providerMessageId: "provider-message-a",
      }),
    );
    expect(mocks.txAttemptUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "ACCEPTED",
          providerMessageId: "provider-message-a",
        }),
      }),
    );
    expect(mocks.txAuditCreateMany).toHaveBeenCalledTimes(1);
    const audit = JSON.stringify(mocks.txAuditCreateMany.mock.calls);
    expect(audit).not.toContain("Sensitive body");
    expect(audit).not.toContain("Expected subject");
  });

  it("refuses when the attempt changed before the repair commits", async () => {
    mocks.txAttemptFindFirst.mockResolvedValue({
      status: "ACCEPTED",
      providerMessageId: "provider-message-a",
    });

    await expect(
      recoverOutboundDelivery(ctx, {
        ...input,
      }),
    ).rejects.toMatchObject({ code: "DELIVERY_ATTEMPT_CHANGED" });
    expect(mocks.txAttemptUpdate).not.toHaveBeenCalled();
  });
});
