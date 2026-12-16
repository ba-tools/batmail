/**
 * The Activity screen's reading of the audit log: newest first, filtered by
 * category, by who acted and by outcome, paged without repeats, naming your
 * own domains and addresses and nothing from your mail. Runs on the
 * throwaway loopback Postgres of the guarded migration validation.
 */
import crypto from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

import { prisma } from "@/platform/db/prisma";
import { appendAuditEvent } from "@/platform/audit";
import { listActivity } from "@/modules/activity";
import { testContext, testWorkerContext } from "../support/context";

const ctx = testContext();
let domainId: string;
let accountId: string;

beforeAll(async () => {
  const domain = await prisma.domain.create({ data: { name: "activity.example.com" } });
  domainId = domain.id;
  accountId = (await prisma.account.create({ data: { domainId, emailAddress: "hello@activity.example.com" } })).id;
  const at = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 12, minutes));
  const events: Array<[number, Parameters<typeof appendAuditEvent>[1], Parameters<typeof appendAuditEvent>[2]]> = [
    [1, ctx, { action: "domain.create", targetType: "domain", targetId: domainId }],
    [2, ctx, { action: "managed_address.create", targetType: "managed_address", targetId: accountId, safeMetadata: { domainId } }],
    [3, testWorkerContext(), { action: "mail.receive", targetType: "message", targetId: crypto.randomUUID() }],
    [4, ctx, { action: "mail.bulk.archive", targetType: "mailbox_item", safeMetadata: { requestedCount: 5, affectedCount: 4 } }],
    [5, ctx, { action: "domain.refresh", targetType: "domain", targetId: domainId, result: "FAILED", reasonCode: "PROVIDER_OPERATION_FAILED" }],
    [6, ctx, { action: "session.sign_out_others", targetType: "session", safeMetadata: { affectedCount: 2 } }],
  ];
  for (const [minute, actor, input] of events) {
    await appendAuditEvent(prisma, actor, input);
    // The log is append-only; the test spreads the times out in its own setup.
    await prisma.$executeRaw`ALTER TABLE public.audit_events DISABLE TRIGGER audit_events_prevent_update_delete`;
    await prisma.$executeRaw`UPDATE public.audit_events SET created_at = ${at(minute)} WHERE action = ${input.action}`;
    await prisma.$executeRaw`ALTER TABLE public.audit_events ENABLE TRIGGER audit_events_prevent_update_delete`;
  }
});

describe("the activity log", () => {
  it("lists everything newest first, in plain terms, with names and counts", async () => {
    const page = await listActivity(ctx, { limit: 50 });
    expect(page.data.map((entry) => [entry.messageKey, entry.actor, entry.result, entry.count, entry.name])).toEqual([
      ["session_sign_out_others", "owner", "succeeded", 2, null],
      ["domain_refresh", "owner", "failed", 1, "activity.example.com"],
      ["mail_bulk_archive", "owner", "succeeded", 4, null],
      ["mail_receive", "worker", "succeeded", 1, null],
      ["managed_address_create", "owner", "succeeded", 1, "hello@activity.example.com"],
      ["domain_create", "owner", "succeeded", 1, "activity.example.com"],
    ]);
    // Only what the screen needs: no ids of mail, no metadata, no reasons.
    expect(Object.keys(page.data[0]).sort()).toEqual(
      ["actor", "at", "category", "count", "id", "messageKey", "name", "result"].sort(),
    );
    expect(page.nextCursor).toBeNull();
  });

  it("filters by category, by who acted, and by what didn't work", async () => {
    expect((await listActivity(ctx, { category: "domains", limit: 50 })).data.map((entry) => entry.messageKey)).toEqual([
      "domain_refresh",
      "managed_address_create",
      "domain_create",
    ]);
    expect((await listActivity(ctx, { category: "mail", limit: 50 })).data.map((entry) => entry.messageKey)).toEqual([
      "mail_bulk_archive",
      "mail_receive",
    ]);
    expect((await listActivity(ctx, { who: "batmail", limit: 50 })).data.map((entry) => entry.messageKey)).toEqual([
      "mail_receive",
    ]);
    expect((await listActivity(ctx, { problemsOnly: true, limit: 50 })).data.map((entry) => entry.messageKey)).toEqual([
      "domain_refresh",
    ]);
  });

  it("pages through without repeats or gaps", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof listActivity>> = await listActivity(ctx, { limit: 4, cursor });
      seen.push(...page.data.map((entry) => entry.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
    // A cursor that isn't one starts from the top instead of failing.
    expect((await listActivity(ctx, { limit: 2, cursor: "not-a-cursor" })).data).toHaveLength(2);
  });
});
