import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  storageFindMany: vi.fn(),
  storageUpdate: vi.fn(),
  transaction: vi.fn(),
  updateMany: vi.fn(),
  mailboxCreateMany: vi.fn(),
  jobUpsert: vi.fn(),
  auditCreateMany: vi.fn(),
  putMailObject: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    storageObject: { findMany: mocks.storageFindMany, update: mocks.storageUpdate },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/platform/storage/mail-objects", () => ({
  configuredMailBucket: (bucket: string) => bucket,
  putMailObject: mocks.putMailObject,
}));

import { completeOutboundQueue } from "@/modules/outbound/infrastructure/queue-outbound";
import { testContext } from "../support/context";

const ctx = testContext();

const input = {
  messageId: "m",
  deliveryAttemptId: "a",
  accountId: "account-a",
  html: "<p>x</p>",
  correlationId: "c",
  actor: { type: "WORKER" as const, source: "outbound" },
};

describe("finishing a reserved message is idempotent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.transaction.mockImplementation(async (work) =>
      work({
        message: { updateMany: mocks.updateMany },
        mailboxItem: { createMany: mocks.mailboxCreateMany },
        job: { upsert: mocks.jobUpsert },
        auditEvent: { createMany: mocks.auditCreateMany },
      }),
    );
  });

  it("stores the body, promotes to READY, files it in Sent and stages the send once", async () => {
    mocks.storageFindMany.mockResolvedValue([{ id: "o", kind: "HTML_BODY", state: "STAGED", objectKey: "messages/m/body.html" }]);
    mocks.updateMany.mockResolvedValue({ count: 1 });
    await completeOutboundQueue(ctx, input);
    expect(mocks.putMailObject).toHaveBeenCalledTimes(1);
    expect(mocks.mailboxCreateMany).toHaveBeenCalledTimes(1);
    expect(mocks.jobUpsert.mock.calls[0][0].create).toMatchObject({ type: "mail.send_message" });
    expect(mocks.auditCreateMany).toHaveBeenCalledTimes(1);
  });

  it("does nothing more when another run already finished it", async () => {
    mocks.storageFindMany.mockResolvedValue([{ id: "o", kind: "HTML_BODY", state: "AVAILABLE", objectKey: "messages/m/body.html" }]);
    mocks.updateMany.mockResolvedValue({ count: 0 });
    await completeOutboundQueue(ctx, input);
    expect(mocks.putMailObject).not.toHaveBeenCalled();
    expect(mocks.mailboxCreateMany).not.toHaveBeenCalled();
    expect(mocks.jobUpsert).not.toHaveBeenCalled();
    expect(mocks.auditCreateMany).not.toHaveBeenCalled();
  });
});
