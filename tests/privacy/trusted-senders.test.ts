import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  mailboxFindFirst: vi.fn(),
  trustedFindUnique: vi.fn(),
  trustedCreate: vi.fn(),
  auditCreateMany: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@/platform/session", () => ({
  requireSession: mocks.requireSession,
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
    mailboxItem: { findFirst: mocks.mailboxFindFirst },
  },
}));

import { POST } from "@/app/api/trusted-senders/route";

const messageId = "01984d40-67d0-7bd1-bb56-34c144230401";
const accountId = "01984d40-67d0-7bd1-bb56-34c144230101";

function request(body: unknown) {
  return new NextRequest("http://localhost/api/trusted-senders", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

describe("POST /api/trusted-senders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireSession.mockResolvedValue({ ctx: { actor: "owner" as const, source: "browser", correlationId: "corr-test", now: () => new Date() } });
    mocks.transaction.mockImplementation(async (work) =>
      work({
        trustedSender: {
          findUnique: mocks.trustedFindUnique,
          create: mocks.trustedCreate,
        },
        auditEvent: { createMany: mocks.auditCreateMany },
      }),
    );
    mocks.trustedFindUnique.mockResolvedValue(null);
    mocks.trustedCreate.mockResolvedValue({ id: "trusted-1" });
  });

  it("trusts the stored sender of a message in the caller's mailbox", async () => {
    mocks.mailboxFindFirst.mockResolvedValue({
      message: {
        direction: "INBOUND",
        fromAddress: "Ada Lovelace <Ada@Example.com>",
      },
    });

    const response = await POST(request({ messageId, accountId }));

    expect(response.status).toBe(201);
    expect(mocks.mailboxFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ messageId, accountId, purgedAt: null }),
      }),
    );
    expect(mocks.trustedCreate).toHaveBeenCalledWith({
      data: { address: "ada@example.com" },
      select: { id: true },
    });
    // The audit event names the change, never the address.
    const audit = JSON.stringify(mocks.auditCreateMany.mock.calls);
    expect(audit).toContain("privacy.trusted_sender.add");
    expect(audit).not.toMatch(/ada@example\.com/i);
  });

  it("refuses a message outside the mailbox without saying why", async () => {
    mocks.mailboxFindFirst.mockResolvedValue(null);
    const response = await POST(request({ messageId, accountId }));
    expect(response.status).toBe(404);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses sent mail and senders without one plain address", async () => {
    mocks.mailboxFindFirst.mockResolvedValue({
      message: { direction: "OUTBOUND", fromAddress: "me@bat.example" },
    });
    expect((await POST(request({ messageId, accountId }))).status).toBe(409);
    mocks.mailboxFindFirst.mockResolvedValue({
      message: { direction: "INBOUND", fromAddress: "undisclosed recipients" },
    });
    expect((await POST(request({ messageId, accountId }))).status).toBe(409);
    expect(mocks.trustedCreate).not.toHaveBeenCalled();
  });

  it("is idempotent, including when two requests race", async () => {
    mocks.mailboxFindFirst.mockResolvedValue({
      message: { direction: "INBOUND", fromAddress: "ada@example.com" },
    });
    mocks.trustedFindUnique.mockResolvedValueOnce({ id: "trusted-1" });
    const repeat = await POST(request({ messageId, accountId }));
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toMatchObject({ created: false });
    expect(mocks.auditCreateMany).not.toHaveBeenCalled();

    mocks.transaction.mockRejectedValueOnce(
      Object.assign(new Error("unique"), { code: "P2002" }),
    );
    const raced = await POST(request({ messageId, accountId }));
    expect(raced.status).toBe(200);
  });

  it("rejects malformed bodies and extra fields", async () => {
    expect((await POST(request({ messageId }))).status).toBe(400);
    expect(
      (await POST(request({ messageId, accountId, address: "x@y.example" }))).status,
    ).toBe(400);
    expect(mocks.mailboxFindFirst).not.toHaveBeenCalled();
  });
});
