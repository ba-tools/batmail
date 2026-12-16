import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  enqueueCatchUpJobs: vi.fn(),
}));

vi.mock("@/platform/session", () => ({
  requireSession: mocks.requireSession,
}));

vi.mock("@/modules/maintenance/infrastructure/reconciliation-scheduler", () => ({
  enqueueCatchUpJobs: mocks.enqueueCatchUpJobs,
}));

import { POST } from "@/app/api/mailbox/reconcile/route";

const ctx = {
  actor: "owner" as const,
  source: "browser",
  correlationId: "corr-test",
  now: () => new Date(),
};

describe("manual missed-mail reconciliation", () => {
  beforeEach(() => {
    mocks.requireSession.mockReset();
    mocks.enqueueCatchUpJobs.mockReset();
    mocks.requireSession.mockResolvedValue({ ctx });
    mocks.enqueueCatchUpJobs.mockResolvedValue(2);
  });

  it("queues one incremental recovery job per receiving domain", async () => {
    const response = await POST(
      new NextRequest("http://localhost/api/mailbox/reconcile", {
        method: "POST",
        headers: {
          "x-correlation-id": "01984d40-67d0-7bd1-bb56-34c144230901",
        },
      }),
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ queued: 2 });
    expect(mocks.enqueueCatchUpJobs).toHaveBeenCalledWith(ctx, {
      idempotencyScope:
        "manual:01984d40-67d0-7bd1-bb56-34c144230901",
    });
  });
});
