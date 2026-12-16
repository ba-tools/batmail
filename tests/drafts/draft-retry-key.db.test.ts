/**
 * A new draft carries the composer's retry key (`clientIdempotencyKey`), so
 * a create the browser sends again, after a lost answer or twice at once,
 * is still one draft. Runs the real drafts route on the throwaway loopback
 * Postgres of the guarded migration validation.
 */
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { beforeAll, describe, expect, it, vi } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

vi.mock("@/platform/session", async () => {
  const { testContext } = await import("../support/context");
  return { requireSession: async () => ({ ctx: testContext("browser") }) };
});

import { prisma } from "@/platform/db/prisma";
import { POST as createDraftRoute } from "@/app/api/drafts/route";

let accountId = "";

beforeAll(async () => {
  const name = `retry-${crypto.randomBytes(4).toString("hex")}.example.com`;
  const domainId = (await prisma.domain.create({ data: { name } })).id;
  accountId = (await prisma.account.create({ data: { domainId, emailAddress: `hello@${name}` } })).id;
});

function create(body: Record<string, unknown>) {
  return createDraftRoute(
    new NextRequest("http://127.0.0.1:3000/api/drafts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId, mode: "new", ...body }),
    }),
  );
}

describe("a draft's retry key", () => {
  it("makes a create sent again one draft", async () => {
    const key = `compose-${crypto.randomUUID()}`;
    const first = await create({ clientIdempotencyKey: key, subject: "Plans" });
    expect(first.status).toBe(201);
    const again = await create({ clientIdempotencyKey: key, subject: "Plans" });
    expect(again.status).toBe(201);
    const [a, b] = [(await first.json()).data.id, (await again.json()).data.id];
    expect(b).toBe(a);
    expect(await prisma.draft.count({ where: { clientIdempotencyKey: key } })).toBe(1);
  });

  it("makes creates sent at once one draft", async () => {
    const key = `compose-${crypto.randomUUID()}`;
    const responses = await Promise.all([1, 2, 3, 4].map(() => create({ clientIdempotencyKey: key })));
    const ids = await Promise.all(
      responses.map(async (response) => {
        expect(response.status).toBe(201);
        return (await response.json()).data.id as string;
      }),
    );
    expect(new Set(ids).size).toBe(1);
    expect(await prisma.draft.count({ where: { clientIdempotencyKey: key } })).toBe(1);
  });

  it("without a key, each create is its own draft", async () => {
    const before = await prisma.draft.count({ where: { accountId } });
    await create({});
    await create({});
    expect(await prisma.draft.count({ where: { accountId } })).toBe(before + 2);
  });

  it("is between 8 and 128 characters", async () => {
    expect((await create({ clientIdempotencyKey: "short12" })).status).toBe(400);
    expect((await create({ clientIdempotencyKey: "k".repeat(129) })).status).toBe(400);
    expect((await create({ clientIdempotencyKey: "eightch8" })).status).toBe(201);
    expect((await create({ clientIdempotencyKey: "k".repeat(128) })).status).toBe(201);
  });
});
