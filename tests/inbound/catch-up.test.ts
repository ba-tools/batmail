import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  InboundNotice,
  ReceivingProvider,
} from "@/platform/email-providers/capabilities";

const mocks = vi.hoisted(() => ({
  domainFindMany: vi.fn(),
  receiptFindMany: vi.fn(),
  messageFindMany: vi.fn(),
  resolveConnectionAdapter: vi.fn(),
  ingest: vi.fn(),
  loadRoutingConfig: vi.fn(),
  listRecent: vi.fn(),
  logPrivateError: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    domain: { findMany: mocks.domainFindMany },
    inboundReceipt: { findMany: mocks.receiptFindMany },
    message: { findMany: mocks.messageFindMany },
  },
}));

vi.mock("@/platform/telemetry/safe-logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/telemetry/safe-logging")>()),
  logPrivateError: mocks.logPrivateError,
}));

vi.mock("@/modules/providers/infrastructure/provider-connections", () => ({
  resolveConnectionAdapter: mocks.resolveConnectionAdapter,
}));

vi.mock("@/modules/inbound/infrastructure/inbound-pipeline", () => ({
  ingestInboundEmail: mocks.ingest,
}));

vi.mock("@/modules/routing/infrastructure/routing-config", () => ({
  loadRoutingConfig: mocks.loadRoutingConfig,
}));

import { catchUpReceivedMail } from "@/modules/inbound/infrastructure/catch-up";
import { InboundIngestionError } from "@/modules/inbound/infrastructure/inbound-receipts";
import { testContext } from "../support/context";

const ctx = testContext();

const notices: InboundNotice[] = Array.from({ length: 10 }, (_, index) => ({
  providerMessageId: `provider-email-${index + 1}`,
  recipients: ["owner@example.com"],
  occurredAt: new Date(
    `2026-07-25T12:${index.toString().padStart(2, "0")}:00.000Z`,
  ),
}));

const receiving: ReceivingProvider = {
  provider: "resend",
  maxRawBytes: 40 * 1024 * 1024,
  trustedAuthServIds: ["amazonses.com"],
  fetchRaw: vi.fn(),
  acknowledge: vi.fn(),
  listRecent: mocks.listRecent,
};

function twoPages() {
  mocks.listRecent
    .mockResolvedValueOnce({
      notices: notices.slice(0, 5),
      next: "provider-email-5",
    })
    .mockResolvedValueOnce({ notices: notices.slice(5) });
}

const receivingFor = vi.fn(async () => receiving);

const routing = {
  domainName: "example.com",
  addresses: [{ id: "account-owner", emailAddress: "owner@example.com" }],
  aliases: [] as Array<{ emailAddress: string; accountId: string }>,
  catchAllAccountId: null as string | null,
  rules: [] as unknown[],
};

describe("received-mail catch-up", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    receivingFor.mockClear();
    mocks.domainFindMany.mockResolvedValue([
      {
        id: "domain-a",
        name: "example.com",
        receivingConnectionId: "connection-a",
        providerSetups: [
          { connectionId: "connection-a", receivingEnabled: true, providerState: null },
        ],
      },
    ]);
    mocks.loadRoutingConfig.mockResolvedValue(routing);
    mocks.receiptFindMany.mockResolvedValue([]);
    mocks.messageFindMany.mockResolvedValue([]);
    twoPages();
  });

  it("imports an outage backlog and stops at the first fully known page next time", async () => {
    const importedIds = new Set<string>();
    mocks.ingest.mockImplementation(async (_ctx, { providerMessageId }) => {
      if (importedIds.has(providerMessageId)) {
        return { status: "duplicate", emailId: providerMessageId };
      }
      importedIds.add(providerMessageId);
      return { status: "imported", emailId: providerMessageId };
    });

    const firstRun = await catchUpReceivedMail(ctx, { receivingFor });

    expect(firstRun).toEqual([
      expect.objectContaining({
        scanned: 10,
        eligible: 10,
        imported: 10,
        duplicates: 0,
        failed: 0,
      }),
    ]);
    expect(receivingFor).toHaveBeenCalledWith({ connectionId: "connection-a" });
    expect(mocks.listRecent).toHaveBeenNthCalledWith(1, undefined, {
      domainName: "example.com",
    });
    expect(mocks.listRecent).toHaveBeenNthCalledWith(2, "provider-email-5", {
      domainName: "example.com",
    });
    expect(mocks.ingest).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({
        domainId: "domain-a",
        connectionId: "connection-a",
        provider: "resend",
        providerMessageId: "provider-email-1",
        source: "reconciliation",
        receiving,
      }),
    );

    twoPages();
    mocks.receiptFindMany.mockImplementation(async ({ where }) =>
      where.providerEmailId.in.map((providerEmailId: string) => ({
        providerEmailId,
      })),
    );

    const secondRun = await catchUpReceivedMail(ctx, { receivingFor });

    expect(secondRun).toEqual([
      expect.objectContaining({
        scanned: 5,
        eligible: 5,
        imported: 0,
        duplicates: 5,
        failed: 0,
      }),
    ]);
    expect(mocks.receiptFindMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          provider: "resend",
          // Discarded receipts are settled too.
          status: { in: ["completed", "discarded"] },
        }),
      }),
    );
    expect(importedIds.size).toBe(10);
    expect(mocks.listRecent).toHaveBeenCalledTimes(3);
  });

  it("only counts what it would import on a dry run", async () => {
    const results = await catchUpReceivedMail(ctx, { receivingFor, dryRun: true });

    expect(results).toEqual([
      expect.objectContaining({ scanned: 10, wouldImport: 10, imported: 0 }),
    ]);
    expect(mocks.ingest).not.toHaveBeenCalled();
  });

  it("skips mail for addresses without a mailbox", async () => {
    mocks.listRecent.mockReset();
    mocks.listRecent.mockResolvedValueOnce({
      notices: [
        { providerMessageId: "stranger", recipients: ["nobody@example.com"] },
      ],
    });

    const results = await catchUpReceivedMail(ctx, { receivingFor });

    expect(results).toEqual([
      expect.objectContaining({ scanned: 1, eligible: 0, imported: 0 }),
    ]);
    expect(mocks.ingest).not.toHaveBeenCalled();
  });

  it("fetches mail for an alias, the catch-all or a rule too, and never another domain's", async () => {
    const listed = [
      { providerMessageId: "alias", recipients: ["Team <team@example.com>"] },
      { providerMessageId: "anything", recipients: ["anything@example.com"] },
      { providerMessageId: "ticket", recipients: ["ticket-12@example.com"] },
      { providerMessageId: "elsewhere", recipients: ["owner@other.example"] },
    ];
    mocks.ingest.mockResolvedValue({ status: "imported" });
    const fetched = async (config: Partial<typeof routing>) => {
      mocks.ingest.mockClear();
      mocks.loadRoutingConfig.mockResolvedValue({ ...routing, ...config });
      mocks.listRecent.mockReset();
      mocks.listRecent.mockResolvedValueOnce({ notices: listed });
      await catchUpReceivedMail(ctx, { receivingFor });
      return mocks.ingest.mock.calls.map(([, input]) => input.providerMessageId);
    };
    expect(await fetched({})).toEqual([]);
    expect(await fetched({ aliases: [{ emailAddress: "team@example.com", accountId: "account-owner" }] })).toEqual(["alias"]);
    expect(await fetched({ catchAllAccountId: "account-owner" })).toEqual(["alias", "anything", "ticket"]);
    const rule = { enabled: true, matchRecipient: "ticket-*", action: "DELIVER", accountId: "account-owner" };
    expect(await fetched({ rules: [rule] })).toEqual(["ticket"]);
    expect(await fetched({ rules: [{ ...rule, enabled: false }, { ...rule, action: "REJECT" }] })).toEqual([]);
  });

  it("reads only the last hours on the look every minute, and only accounts it fetches from", async () => {
    mocks.ingest.mockResolvedValue({ status: "imported" });
    const shared = vi.fn(async () => ({ ...receiving, accountInbox: true }));
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
    mocks.listRecent.mockReset();
    mocks.listRecent
      .mockResolvedValueOnce({
        notices: [{ providerMessageId: "new", recipients: ["owner@example.com"], occurredAt: at(1) }],
        next: "new",
      })
      .mockResolvedValueOnce({
        notices: [{ providerMessageId: "older", recipients: ["owner@example.com"], occurredAt: at(5 * 60) }],
        next: "older",
      });
    const results = await catchUpReceivedMail(ctx, { receivingFor: shared, recentOnly: true });
    expect(results).toEqual([expect.objectContaining({ scanned: 2, imported: 2 })]);
    expect(mocks.listRecent).toHaveBeenCalledTimes(2);

    mocks.listRecent.mockClear();
    await catchUpReceivedMail(ctx, { receivingFor, recentOnly: true });
    expect(mocks.listRecent).not.toHaveBeenCalled();
  });

  it("lets a failed email wait longer after each try on the look every minute", async () => {
    mocks.ingest.mockResolvedValue({ status: "imported" });
    const shared = vi.fn(async () => ({ ...receiving, accountInbox: true }));
    const tried = (providerEmailId: string, attemptCount: number, minutesAgo: number) => ({
      providerEmailId,
      attemptCount,
      lastAttemptAt: new Date(Date.now() - minutesAgo * 60_000),
    });
    mocks.receiptFindMany.mockImplementation(async ({ where }) =>
      where.status.in.includes("failed")
        ? [tried("provider-email-1", 1, 1), tried("provider-email-2", 1, 3), tried("provider-email-3", 9, 30)]
        : [],
    );
    mocks.listRecent.mockReset();
    mocks.listRecent.mockResolvedValue({ notices: notices.slice(0, 3) });
    await catchUpReceivedMail(ctx, { receivingFor: shared, recentOnly: true });
    expect(mocks.ingest.mock.calls.map(([, input]) => input.providerMessageId)).toEqual(["provider-email-2"]);

    // The full catch-up tries them all.
    mocks.ingest.mockClear();
    await catchUpReceivedMail(ctx, { receivingFor: shared });
    expect(mocks.ingest).toHaveBeenCalledTimes(3);
  });

  it("counts a failed email and logs its error code and where it failed, never its text", async () => {
    mocks.ingest.mockImplementation(async (_ctx, { providerMessageId }) => {
      if (providerMessageId === "provider-email-3") {
        throw new Error("Subject: private launch plans");
      }
      return { status: "imported" };
    });

    const results = await catchUpReceivedMail(ctx, { receivingFor });

    expect(results).toEqual([
      expect.objectContaining({ imported: 9, failed: 1 }),
    ]);
    expect(mocks.logPrivateError).toHaveBeenCalledWith(
      "inbound_catch_up_item_failed",
      {
        domainId: "domain-a",
        provider: "resend",
        errorCode: "INBOUND_PROCESSING_FAILED",
        error: expect.objectContaining({ name: "Error" }),
      },
    );
    expect(JSON.stringify(mocks.logPrivateError.mock.calls)).not.toContain(
      "private launch plans",
    );
  });

  it("counts mail another run is storing as in progress, not failed", async () => {
    mocks.ingest.mockImplementation(async (_ctx, { providerMessageId }) => {
      if (providerMessageId === "provider-email-3") {
        throw new InboundIngestionError("INGESTION_ALREADY_PROCESSING");
      }
      if (providerMessageId === "provider-email-4") {
        throw new InboundIngestionError("IDENTICAL_COPY_IN_PROGRESS");
      }
      return { status: "imported" };
    });

    const results = await catchUpReceivedMail(ctx, { receivingFor });

    expect(results).toEqual([
      expect.objectContaining({ imported: 8, inProgress: 2, failed: 0 }),
    ]);
    expect(mocks.logPrivateError).not.toHaveBeenCalled();
  });

  it("refuses a provider cursor that does not move", async () => {
    mocks.listRecent.mockReset();
    mocks.listRecent
      .mockResolvedValueOnce({ notices: notices.slice(0, 1), next: "same" })
      .mockResolvedValueOnce({ notices: notices.slice(1, 2), next: "same" });
    mocks.ingest.mockResolvedValue({ status: "imported" });

    await expect(catchUpReceivedMail(ctx, { receivingFor })).rejects.toThrow(
      "PROVIDER_CURSOR_INVALID",
    );
  });

  it("also reads an old provider that still receives or drains during a switch", async () => {
    mocks.domainFindMany.mockResolvedValue([
      {
        id: "domain-a",
        name: "example.com",
        receivingConnectionId: "connection-new",
        providerSetups: [
          { connectionId: "connection-new", receivingEnabled: true, providerState: null },
          { connectionId: "connection-old", receivingEnabled: true, providerState: null },
          {
            connectionId: "connection-draining",
            receivingEnabled: false,
            providerState: { drainUntil: new Date(Date.now() + 60_000).toISOString() },
          },
          {
            connectionId: "connection-drained",
            receivingEnabled: false,
            providerState: { drainUntil: new Date(Date.now() - 60_000).toISOString() },
          },
          { connectionId: "connection-sending", receivingEnabled: false, providerState: {} },
        ],
      },
    ]);
    mocks.listRecent.mockReset();
    mocks.listRecent.mockResolvedValue({ notices: [] });

    const results = await catchUpReceivedMail(ctx, { receivingFor });

    expect(mocks.domainFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          providerSetups: {
            where: { connection: { status: "ACTIVE" } },
            select: { connectionId: true, receivingEnabled: true, providerState: true },
          },
        }),
      }),
    );
    expect(receivingFor.mock.calls).toEqual([
      [{ connectionId: "connection-new" }],
      [{ connectionId: "connection-old" }],
      [{ connectionId: "connection-draining" }],
    ]);
    expect(results).toHaveLength(3);
  });

  it("skips providers that push mail on a polling-only look", async () => {
    mocks.ingest.mockResolvedValue({ status: "imported" });

    const pushed = await catchUpReceivedMail(ctx, { receivingFor, pollingOnly: true });
    expect(pushed).toEqual([expect.objectContaining({ scanned: 0 })]);
    expect(mocks.listRecent).not.toHaveBeenCalled();

    const dropBox = vi.fn(async () => ({ ...receiving, pollsForMail: true }));
    const polled = await catchUpReceivedMail(ctx, { receivingFor: dropBox, pollingOnly: true });
    expect(polled).toEqual([expect.objectContaining({ scanned: 10, imported: 10 })]);
  });

  it("uses the domain's receiving connection when no seam is given", async () => {
    mocks.resolveConnectionAdapter.mockResolvedValue({
      adapter: { provider: "resend", receiving },
    });
    mocks.ingest.mockResolvedValue({ status: "imported" });

    await catchUpReceivedMail(ctx);

    expect(mocks.resolveConnectionAdapter).toHaveBeenCalledWith(
      ctx,
      "connection-a",
    );
  });

  it("refuses a receiving connection whose provider cannot receive", async () => {
    mocks.resolveConnectionAdapter.mockResolvedValue({
      adapter: { provider: "resend" },
    });

    await expect(catchUpReceivedMail(ctx)).rejects.toThrow(
      "PROVIDER_CANNOT_RECEIVE",
    );
  });
});
