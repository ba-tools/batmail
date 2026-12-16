import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getTrashRetention: vi.fn(),
  setTrashRetention: vi.fn(),
}));

vi.mock("@/platform/session", () => ({ requireSession: mocks.requireSession }));

vi.mock("@/modules/mail-storage", async () => {
  const domain = await vi.importActual<typeof import("@/modules/mail-storage/domain/trash-retention")>(
    "@/modules/mail-storage/domain/trash-retention",
  );
  class TrashRetentionError extends Error {
    constructor(public readonly code: string) {
      super(code);
    }
  }
  return {
    TRASH_RETENTION_DAYS: domain.TRASH_RETENTION_DAYS,
    TrashRetentionError,
    getTrashRetention: mocks.getTrashRetention,
    setTrashRetention: mocks.setTrashRetention,
  };
});

import { GET, PUT } from "@/app/api/settings/trash-retention/route";
import { TrashRetentionError } from "@/modules/mail-storage";
import { isTrashRetentionDays, trashPurgeCutoff } from "@/modules/mail-storage/domain/trash-retention";

const session = { ctx: { actor: "owner" as const, source: "browser", correlationId: "corr-test", now: () => new Date() } };

function put(body: unknown) {
  return new NextRequest("http://localhost/api/settings/trash-retention", {
    method: "PUT",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

describe("the Trash retention setting", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.requireSession.mockResolvedValue(session);
  });

  it("offers fixed periods and counts them from when mail went to Trash", () => {
    expect([30, 60, 90, 180, 365].every(isTrashRetentionDays)).toBe(true);
    expect([0, 1, 45, 366, "30", null].some(isTrashRetentionDays)).toBe(false);
    expect(trashPurgeCutoff(new Date("2026-03-31T12:00:00Z"), 30).toISOString()).toBe("2026-03-01T12:00:00.000Z");
  });

  it("is behind the session", async () => {
    mocks.requireSession.mockResolvedValue({ response: NextResponse.json({ error: "Sign in" }, { status: 401 }) });
    expect((await GET(new NextRequest("http://localhost/api/settings/trash-retention"))).status).toBe(401);
    expect((await PUT(put({ trashRetentionDays: 30 }))).status).toBe(401);
    expect(mocks.getTrashRetention).not.toHaveBeenCalled();
    expect(mocks.setTrashRetention).not.toHaveBeenCalled();
  });

  it("answers the policy and the choices, uncached", async () => {
    mocks.getTrashRetention.mockResolvedValue({ trashRetentionDays: null, updatedAt: null });
    const response = await GET(new NextRequest("http://localhost/api/settings/trash-retention"));
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      data: { trashRetentionDays: null, choices: [30, 60, 90, 180, 365], updatedAt: null },
    });
  });

  it("sets a period or turns it off, and refuses anything else", async () => {
    mocks.setTrashRetention.mockImplementation(async (_ctx, input) => ({ ...input, updatedAt: new Date(0) }));
    expect((await PUT(put({ trashRetentionDays: 60 }))).status).toBe(200);
    expect((await PUT(put({ trashRetentionDays: null }))).status).toBe(200);
    expect(mocks.setTrashRetention).toHaveBeenNthCalledWith(1, session.ctx, { trashRetentionDays: 60 });
    expect(mocks.setTrashRetention).toHaveBeenNthCalledWith(2, session.ctx, { trashRetentionDays: null });

    for (const body of [{}, { trashRetentionDays: "30" }, { trashRetentionDays: 30, extra: true }, "not json"]) {
      expect((await PUT(put(body))).status).toBe(400);
    }
    mocks.setTrashRetention.mockRejectedValue(new TrashRetentionError("RETENTION_DAYS_INVALID"));
    const refused = await PUT(put({ trashRetentionDays: 45 }));
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toEqual({ error: "RETENTION_DAYS_INVALID" });
  });
});
