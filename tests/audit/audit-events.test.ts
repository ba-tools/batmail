import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  auditCreateMany: vi.fn(),
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
  },
}));

import {
  runAuditedMutation,
} from "@/platform/audit/infrastructure/audit-events";
import {
  requestCorrelationId,
  withCorrelationId,
} from "@/platform/correlation/correlation";
import { testContext } from "../support/context";

const ctx = testContext("browser");

describe("transactional audit boundary", () => {
  beforeEach(() => {
    mocks.transaction.mockReset();
    mocks.auditCreateMany.mockReset();
    mocks.transaction.mockImplementation(async (callback) =>
      callback({ auditEvent: { createMany: mocks.auditCreateMany } }),
    );
    mocks.auditCreateMany.mockResolvedValue({ count: 1 });
  });

  it("appends the audit before the mutation transaction resolves", async () => {
    const result = await runAuditedMutation(
      ctx, async () => ({ id: "account-a", affectedCount: 1 }),
      {
        action: "managed_address.create",
        targetType: "managed_address",
        targetId: (created) => created.id,
        safeMetadata: (created) => ({
          affectedCount: created.affectedCount,
        }),
      },
    );

    expect(result).toEqual({ id: "account-a", affectedCount: 1 });
    expect(mocks.auditCreateMany).toHaveBeenCalledWith({
      data: [{
        correlationId: ctx.correlationId,
        actorType: "OWNER",
        actorId: null,
        source: "browser",
        action: "managed_address.create",
        targetType: "managed_address",
        targetId: "account-a",
        result: "SUCCEEDED",
        reasonCode: undefined,
        policyReference: undefined,
        safeMetadata: { affectedCount: 1 },
        recovery: undefined,
      }],
    });
  });

  it("fails the command when the audit append fails", async () => {
    mocks.auditCreateMany.mockRejectedValue(new Error("audit unavailable"));

    await expect(
      runAuditedMutation(
        ctx, async () => ({ id: "account-a" }),
        {
          action: "managed_address.create",
          targetType: "managed_address",
        },
      ),
    ).rejects.toThrow("audit unavailable");
  });
});

describe("correlation IDs", () => {
  it("preserves a valid caller UUID and returns it in the response", () => {
    const request = new NextRequest("https://example.com/api/test", {
      headers: {
        "x-correlation-id": "01984D40-67D0-7BD1-BB56-34C144230004",
      },
    });
    const id = requestCorrelationId(request);
    const response = withCorrelationId(NextResponse.json({ ok: true }), id);

    expect(id).toBe("01984d40-67d0-7bd1-bb56-34c144230004");
    expect(response.headers.get("x-correlation-id")).toBe(id);
  });

  it("replaces malformed caller values with a UUID", () => {
    const request = new NextRequest("https://example.com/api/test", {
      headers: { "x-correlation-id": "mail-body-or-secret" },
    });

    expect(requestCorrelationId(request)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
