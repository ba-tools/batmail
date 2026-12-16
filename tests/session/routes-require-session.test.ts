import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  accountFindMany: vi.fn(),
  accountFindFirstOrThrow: vi.fn(),
  accountCreate: vi.fn(),
  accountUpdateMany: vi.fn(),
  accountDeleteMany: vi.fn(),
  domainFindFirst: vi.fn(),
  mailboxFindFirst: vi.fn(),
  auditCreateMany: vi.fn(),
  transaction: vi.fn(),
  readMailObject: vi.fn(),
  deleteMailObject: vi.fn(),
}));

vi.mock("@/platform/session", () => ({
  requireSession: mocks.requireSession,
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
    account: {
      findMany: mocks.accountFindMany,
      findFirst: vi.fn(),
    },
    domain: {
      findFirst: mocks.domainFindFirst,
    },
    mailboxItem: {
      findFirst: mocks.mailboxFindFirst,
      // No copy is in an archived mailbox.
      count: vi.fn(async () => 0),
    },
  },
}));

vi.mock("@/platform/storage/mail-objects", () => ({
  readMailObject: mocks.readMailObject,
  deleteMailObject: mocks.deleteMailObject,
}));

import {
  GET as listAccounts,
  POST as createAccount,
} from "@/app/api/accounts/route";
import { PATCH as updateAccount } from "@/app/api/accounts/[id]/route";
import { DELETE as deleteEmail } from "@/app/api/emails/[id]/route";

const session = {
  ctx: { actor: "owner" as const, source: "browser", correlationId: "corr-test", now: () => new Date() },
};

describe("routes behind the session", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.requireSession.mockResolvedValue(session);
    mocks.transaction.mockImplementation(async (callback) =>
      callback({
        account: {
          create: mocks.accountCreate,
          updateMany: mocks.accountUpdateMany,
          deleteMany: mocks.accountDeleteMany,
          findFirstOrThrow: mocks.accountFindFirstOrThrow,
          findFirst: vi.fn(async () => ({ domainId: "domain-a" })),
        },
        domain: {
          findFirst: mocks.domainFindFirst,
          count: vi.fn(async () => 1),
        },
        auditEvent: {
          createMany: mocks.auditCreateMany,
        },
        // The domain's shared lock.
        $executeRaw: vi.fn(async () => 0),
      }),
    );
  });

  it("lists addresses in use for a signed-in browser", async () => {
    mocks.accountFindMany.mockResolvedValue([]);

    const response = await listAccounts(new NextRequest("http://localhost/api/accounts"));

    expect(response.status).toBe(200);
    expect(mocks.accountFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          retiredAt: null,
          // Only addresses in use: archived ones are history.
          archivedAt: null,
          domain: { lifecycle: "ACTIVE" },
        },
      }),
    );
  });

  it("cannot create an address on a domain that is not in use", async () => {
    mocks.domainFindFirst.mockResolvedValue(null);

    const response = await createAccount(
      new NextRequest("http://localhost/api/accounts", {
        method: "POST",
        body: JSON.stringify({ name: "alice", domain: "example.com" }),
        headers: { "content-type": "application/json" },
      }),
    );

    expect(response.status).toBe(404);
    expect(mocks.domainFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          name: "example.com",
          // Verified, or set up with a provider and being verified.
          OR: [
            { verified: true, receivingEnabled: true },
            { verified: true, sendingEnabled: true },
            { verified: false, receivingConnectionId: { not: null } },
            { verified: false, sendingConnectionId: { not: null } },
          ],
          // Only a domain in use.
          lifecycle: "ACTIVE",
        },
      }),
    );
    expect(mocks.accountCreate).not.toHaveBeenCalled();
  });

  it("changes an address only on a domain in use", async () => {
    mocks.accountUpdateMany.mockResolvedValue({ count: 1 });
    mocks.accountFindFirstOrThrow.mockResolvedValue({
      id: "account-a",
      displayName: "Updated",
    });

    const response = await updateAccount(
      new NextRequest("http://localhost/api/accounts/account-a", {
        method: "PATCH",
        body: JSON.stringify({ displayName: "Updated" }),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: "account-a" }) },
    );

    expect(response.status).toBe(200);
    expect(mocks.accountUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "account-a", domain: { lifecycle: "ACTIVE" } },
      }),
    );
  });

  it("does not read storage or delete an email the address does not hold", async () => {
    mocks.mailboxFindFirst.mockResolvedValue(null);

    const response = await deleteEmail(
      new NextRequest(
        "http://localhost/api/emails/email-b?accountId=account-a",
        {
          method: "DELETE",
        },
      ),
      { params: Promise.resolve({ id: "email-b" }) },
    );

    expect(response.status).toBe(404);
    expect(mocks.mailboxFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          messageId: "email-b",
          accountId: "account-a",
        }),
      }),
    );
    expect(mocks.readMailObject).not.toHaveBeenCalled();
    expect(mocks.deleteMailObject).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("answers a signed-out request with the session's refusal, touching nothing", async () => {
    mocks.requireSession.mockResolvedValue({ response: new Response(null, { status: 401 }) });
    const listed = await listAccounts(new NextRequest("http://localhost/api/accounts"));
    const removed = await deleteEmail(
      new NextRequest("http://localhost/api/emails/email-b?accountId=account-a", { method: "DELETE" }),
      { params: Promise.resolve({ id: "email-b" }) },
    );
    expect(listed.status).toBe(401);
    expect(removed.status).toBe(401);
    expect(mocks.accountFindMany).not.toHaveBeenCalled();
    expect(mocks.mailboxFindFirst).not.toHaveBeenCalled();
  });
});
