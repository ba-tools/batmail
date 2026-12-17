/**
 * Without a public address no event reaches batmail, so the worker asks
 * Resend how each recent send went and records what changed, the way a
 * webhook's event would be. Also the daily cleanup of finished jobs. Runs as
 * the worker's own login on the throwaway loopback Postgres of the guarded
 * migration validation; Resend's side is in memory.
 */
import crypto from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ProviderSendRecord, SendingProvider } from "@/platform/email-providers/capabilities";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const state = vi.hoisted(() => ({
  lastEvents: new Map<string, string>(),
  recipients: new Map<string, string[]>(),
  lookUps: [] as string[],
  sending: null as unknown,
}));

vi.mock("@/platform/email-providers/registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/email-providers/registry")>();
  return {
    ...original,
    adapterFor(provider: string) {
      if (provider !== "resend") throw new Error("wrong adapter");
      return {
        provider: "resend",
        checkCredential: async () => ["receiving", "sending", "domain_setup"],
        sending: state.sending,
      };
    },
  };
});

import { prisma } from "@/platform/db/prisma";
import { resendEventFromRecord } from "@/platform/email-providers/resend/resend-adapter";
import {
  checkDeliveryStatuses,
  scheduleDeliveryStatusChecks,
} from "@/modules/outbound/infrastructure/delivery-status-checks";
import { deleteFinishedJobs } from "@/platform/jobs/infrastructure/finished-jobs";
import { credentialPurposeFor } from "@/platform/email-providers/registry";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { testContext } from "../support/context";

const ctx = testContext();
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

state.sending = {
  provider: "resend",
  idempotencyWindowMs: DAY,
  async send() {
    throw new Error("never sends here");
  },
  async lookUp(id: string): Promise<ProviderSendRecord | null> {
    state.lookUps.push(id);
    return {
      providerMessageId: id,
      from: "me@example.com",
      to: state.recipients.get(id) ?? [],
      cc: [],
      bcc: [],
      replyTo: [],
      subject: "Hello",
      createdAt: new Date(),
      lastEvent: state.lastEvents.get(id) ?? "sent",
    };
  },
  deliveryEventFromRecord: resendEventFromRecord,
} satisfies SendingProvider;

describe("delivery status by polling", () => {
  const run = crypto.randomBytes(4).toString("hex");
  const domainName = `${run}.delivery-status.example`;
  let connectionId = "";
  let accountId = "";

  beforeAll(async () => {
    connectionId = (
      await prisma.$transaction(async (transaction) => {
        const created = await transaction.providerConnection.create({
          data: {
            provider: "resend",
            name: `Resend ${run}`,
            isDefault: true,
            capabilities: ["receiving", "sending", "domain_setup"],
            checkedAt: new Date(),
          },
        });
        const vaultItemId = await createVaultItem(transaction, ctx, {
          purpose: credentialPurposeFor("resend"),
          plaintext: "re_test_key",
        });
        await transaction.providerConnectionCredential.create({
          data: { connectionId: created.id, vaultItemId, verifiedAt: new Date() },
        });
        return created;
      })
    ).id;
    const domainId = (
      await prisma.domain.create({
        data: {
          name: domainName,
          receivingConnectionId: connectionId,
          sendingConnectionId: connectionId,
          receivingEnabled: true,
          sendingEnabled: true,
          verified: true,
          verificationStatus: "VERIFIED",
        },
      })
    ).id;
    accountId = (await prisma.account.create({ data: { domainId, emailAddress: `me@${domainName}` } })).id;
  });

  async function accepted(to: string[], acceptedAt = new Date(Date.now() - 2 * MINUTE)) {
    const thread = await prisma.thread.create({ data: {} });
    const message = await prisma.message.create({
      data: {
        threadId: thread.id,
        sendingAccountId: accountId,
        direction: "OUTBOUND",
        status: "STAGING",
        provider: "resend",
        fromAddress: `me@${domainName}`,
        subject: "Hello",
        textBody: "Hi",
        rfcMessageId: `<${crypto.randomUUID()}@${domainName}>`,
      },
    });
    for (const [ordinal, address] of to.entries()) {
      await prisma.messageRecipient.create({
        data: { messageId: message.id, type: "TO", address, normalizedAddress: address, ordinal },
      });
    }
    await prisma.message.update({ where: { id: message.id }, data: { status: "READY", readyAt: new Date() } });
    const providerMessageId = `re-${crypto.randomUUID()}`;
    state.recipients.set(providerMessageId, to);
    const attempt = await prisma.deliveryAttempt.create({
      data: {
        messageId: message.id,
        attemptNumber: 1,
        status: "ACCEPTED",
        provider: "resend",
        connectionId,
        providerMessageId,
        providerIdempotencyKey: crypto.randomUUID(),
        requestHash: "a".repeat(64),
        startedAt: acceptedAt,
        acceptedAt,
      },
    });
    return { attempt, providerMessageId };
  }

  const statusOf = async (id: string) => (await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id } })).status;

  it("shows delivered, bounced and reported as spam, and suppresses only a complaint's address", async () => {
    const delivered = await accepted(["ada@example.net"]);
    const bounced = await accepted(["bounce@example.net"]);
    const complained = await accepted(["spam@example.net"]);
    const pending = await accepted(["slow@example.net"]);
    state.lastEvents.set(delivered.providerMessageId, "delivered");
    state.lastEvents.set(bounced.providerMessageId, "bounced");
    state.lastEvents.set(complained.providerMessageId, "complained");

    expect(await scheduleDeliveryStatusChecks(ctx, MINUTE)).toBe(1);
    const result = await checkDeliveryStatuses(ctx, { pauseMs: 0 });

    expect(result).toEqual({ looked: 4, changed: 3, failed: 0 });
    expect(await statusOf(delivered.attempt.id)).toBe("DELIVERED");
    expect(await statusOf(bounced.attempt.id)).toBe("BOUNCED");
    expect(await statusOf(complained.attempt.id)).toBe("COMPLAINED");
    expect(await statusOf(pending.attempt.id)).toBe("ACCEPTED");
    expect(await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: bounced.attempt.id } })).toMatchObject({
      providerEventType: "email.bounced",
      completedAt: expect.any(Date),
      statusCheckedAt: expect.any(Date),
    });
    // Recorded like a webhook's event, once per state.
    expect(
      await prisma.providerMailEvent.findMany({
        where: { deliveryAttemptId: complained.attempt.id },
        select: { providerEventId: true, deliveryStatus: true },
      }),
    ).toEqual([{ providerEventId: `lookup:${complained.providerMessageId}:complained`, deliveryStatus: "COMPLAINED" }]);
    expect(
      (await prisma.suppressedAddress.findMany({ select: { address: true, reason: true } })).filter((row) =>
        row.address.endsWith("@example.net"),
      ),
    ).toEqual([{ address: "spam@example.net", reason: "COMPLAINT" }]);
  });

  it("asks again only when due, never about a final status, and records each state once", async () => {
    const sent = await accepted(["later@example.net"]);
    const now = new Date();
    state.lookUps = [];
    await checkDeliveryStatuses(ctx, { pauseMs: 0, now });
    expect(state.lookUps).toContain(sent.providerMessageId);

    // Asked a moment ago: not yet again.
    state.lookUps = [];
    await checkDeliveryStatuses(ctx, { pauseMs: 0, now: new Date(now.getTime() + 10_000) });
    expect(state.lookUps).not.toContain(sent.providerMessageId);

    state.lastEvents.set(sent.providerMessageId, "delivered");
    await checkDeliveryStatuses(ctx, { pauseMs: 0, now: new Date(now.getTime() + 2 * MINUTE) });
    expect(await statusOf(sent.attempt.id)).toBe("DELIVERED");

    // Opened later: still delivered, nothing new recorded.
    state.lastEvents.set(sent.providerMessageId, "opened");
    await checkDeliveryStatuses(ctx, { pauseMs: 0, now: new Date(now.getTime() + 7 * 60 * MINUTE) });
    expect(await prisma.providerMailEvent.count({ where: { deliveryAttemptId: sent.attempt.id } })).toBe(1);

    // Final statuses (the first test's bounce and complaint) aren't asked again.
    state.lookUps = [];
    await checkDeliveryStatuses(ctx, { pauseMs: 0, now: new Date(now.getTime() + 2 * DAY) });
    const finals = await prisma.deliveryAttempt.findMany({
      where: { status: { in: ["BOUNCED", "COMPLAINED"] } },
      select: { providerMessageId: true },
    });
    expect(finals.length).toBeGreaterThan(0);
    for (const final of finals) expect(state.lookUps).not.toContain(final.providerMessageId);
  });

  it("leaves a send that never reaches a final status as it is once it is old", async () => {
    const old = await accepted(["never@example.net"], new Date(Date.now() - 5 * DAY));
    state.lookUps = [];
    await checkDeliveryStatuses(ctx, { pauseMs: 0 });
    expect(state.lookUps).not.toContain(old.providerMessageId);
    expect(await statusOf(old.attempt.id)).toBe("ACCEPTED");
  });

  it("ends the run at a failed look and tries again next time", async () => {
    const first = await accepted(["one@example.net"]);
    const second = await accepted(["two@example.net"]);
    const sending = state.sending as SendingProvider;
    const failing: SendingProvider = {
      ...sending,
      async lookUp() {
        throw new Error("rate limited");
      },
    };
    const result = await checkDeliveryStatuses(ctx, { pauseMs: 0, sendingFor: async () => failing });
    expect(result).toMatchObject({ looked: 0, failed: 1 });
    for (const attempt of [first.attempt, second.attempt]) {
      expect((await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).statusCheckedAt).toBeNull();
    }
  });
});

describe("the daily cleanup of finished jobs", () => {
  it("deletes jobs finished long ago and keeps the rest", async () => {
    const days = (count: number) => new Date(Date.now() - count * DAY);
    const job = (key: string, data: Record<string, unknown>) =>
      prisma.job.create({
        data: {
          queue: "maintenance",
          type: "mail.catch_up_domain",
          payload: {},
          correlationId: crypto.randomUUID(),
          idempotencyKey: `cleanup-test:${key}`,
          ...data,
        },
      });
    await job("old-success", { status: "SUCCEEDED", completedAt: days(15) });
    await job("old-cancelled", { status: "CANCELLED", completedAt: days(20) });
    await job("recent-success", { status: "SUCCEEDED", completedAt: days(13) });
    await job("old-dead", {
      status: "DEAD_LETTER",
      deadLetteredAt: days(91),
      deadLetterReason: "test",
      attemptCount: 1,
      maxAttempts: 1,
    });
    await job("recent-dead", {
      status: "DEAD_LETTER",
      deadLetteredAt: days(30),
      deadLetterReason: "test",
      attemptCount: 1,
      maxAttempts: 1,
    });
    await job("waiting", { status: "PENDING", createdAt: days(60), runAt: days(60) });

    expect(await deleteFinishedJobs(ctx)).toBe(3);
    const left = await prisma.job.findMany({
      where: { idempotencyKey: { startsWith: "cleanup-test:" } },
      select: { idempotencyKey: true },
      orderBy: { idempotencyKey: "asc" },
    });
    expect(left.map((row) => row.idempotencyKey)).toEqual([
      "cleanup-test:recent-dead",
      "cleanup-test:recent-success",
      "cleanup-test:waiting",
    ]);
  });
});
