/**
 * Resend replaces our Message-ID and reports its own only after the send
 * has left its queue. Accepting a send stages a follow-up job in the same
 * transaction; the job looks the id up, retries while Resend has none yet,
 * and records it once, so replies to the email thread. Runs on the
 * throwaway loopback Postgres of the guarded migration validation;
 * Resend's side is in memory.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ProviderSendRecord, SendingProvider } from "@/platform/email-providers/capabilities";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const state = vi.hoisted(() => ({
  deliveredMessageId: null as string | null,
  lookUps: 0,
  sends: 0,
  from: "me@example.com",
  sending: null as unknown,
}));

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `delivered-id-${bucket}`,
  async putMailObject() {},
  async readMailObject() {
    throw new Error("NoSuchKey");
  },
  async deleteMailObject() {},
  async headMailObject() {
    return null;
  },
  async listMailObjects() {
    return [];
  },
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
import { handleWorkerJob } from "@/worker/handlers";
import { WorkerJobError } from "@/platform/jobs/domain/job-contracts";
import { deliverAttempt } from "@/modules/outbound/infrastructure/deliver-attempt";
import { scheduleDeliveredMessageIdLookUps } from "@/modules/outbound/infrastructure/delivered-message-id";
import { recoverOutboundDelivery } from "@/modules/outbound/infrastructure/delivery-recovery";
import { credentialPurposeFor } from "@/platform/email-providers/registry";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { testContext, testSystemContext } from "../support/context";

const ctx = testContext();

function fakeResend(providerMessageId: string, reportsLater = true): SendingProvider {
  return {
    provider: "resend",
    idempotencyWindowMs: 24 * 60 * 60 * 1000,
    reportsDeliveredMessageIdLater: reportsLater,
    async send() {
      state.sends += 1;
      return { providerMessageId };
    },
    async lookUp(id: string): Promise<ProviderSendRecord | null> {
      state.lookUps += 1;
      return {
        providerMessageId: id,
        from: state.from,
        to: ["ada@example.net"],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: "Hello",
        createdAt: new Date(),
        lastEvent: state.deliveredMessageId ? "delivered" : "queued",
        deliveredMessageId: state.deliveredMessageId,
      };
    },
  };
}

describe("the Message-ID Resend sends with is recorded after acceptance", () => {
  const run = crypto.randomBytes(4).toString("hex");
  const domainName = `${run}.resend-delivered.example`;
  let connectionId = "";
  let accountId = "";
  let domainId = "";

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
    state.from = `me@${domainName}`;
    domainId = (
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
    await prisma.domainProviderSetup.create({
      data: { domainId, connectionId, provider: "resend", providerDomainId: `rd-${run}`, receivingEnabled: true, sendingEnabled: true },
    });
    accountId = (await prisma.account.create({ data: { domainId, emailAddress: `me@${domainName}` } })).id;
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  async function sentAttempt() {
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
    await prisma.messageRecipient.create({
      data: { messageId: message.id, type: "TO", address: "ada@example.net", normalizedAddress: "ada@example.net", ordinal: 0 },
    });
    await prisma.message.update({ where: { id: message.id }, data: { status: "READY", readyAt: new Date() } });
    const attempt = await prisma.deliveryAttempt.create({
      data: {
        messageId: message.id,
        attemptNumber: 1,
        status: "SENDING",
        provider: "resend",
        connectionId,
        providerIdempotencyKey: crypto.randomUUID(),
        requestHash: "a".repeat(64),
      },
    });
    return { message, attempt };
  }

  function followUps(deliveryAttemptId: string) {
    return prisma.job.findMany({
      where: { type: "mail.record_delivered_message_id", payload: { path: ["deliveryAttemptId"], equals: deliveryAttemptId } },
      orderBy: { createdAt: "asc" },
    });
  }

  async function runFollowUp(deliveryAttemptId: string) {
    const job = await prisma.job.findFirstOrThrow({
      where: {
        type: "mail.record_delivered_message_id",
        status: { in: ["PENDING", "RETRY_SCHEDULED"] },
        payload: { path: ["deliveryAttemptId"], equals: deliveryAttemptId },
      },
      orderBy: { createdAt: "desc" },
    });
    return handleWorkerJob(ctx, {
      id: job.id,
      correlationId: job.correlationId,
      queue: job.queue,
      type: job.type,
      payload: job.payload,
      attemptCount: 1,
      maxAttempts: job.maxAttempts,
      idempotencyKey: job.idempotencyKey,
      leaseOwner: "test",
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
  }

  it("stages the look-up with the acceptance, retries while Resend has no id, then records it once", async () => {
    const { message, attempt } = await sentAttempt();
    const providerMessageId = `re-${crypto.randomUUID()}`;
    state.sending = fakeResend(providerMessageId);
    state.deliveredMessageId = null;
    const before = Date.now();
    await deliverAttempt(ctx, {
      deliveryAttemptId: attempt.id,
      sending: state.sending as SendingProvider,
    });

    const jobs = await prisma.job.findMany({
      where: { type: "mail.record_delivered_message_id", payload: { path: ["deliveryAttemptId"], equals: attempt.id } },
    });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ queue: "outbound", status: "PENDING" });
    expect(jobs[0].runAt.getTime()).toBeGreaterThan(before);

    // Resend has not reported it yet: a retry, nothing recorded.
    const pending = await runFollowUp(attempt.id).catch((error: unknown) => error);
    expect(pending).toBeInstanceOf(WorkerJobError);
    expect(pending).toMatchObject({ category: "TRANSIENT", code: "DELIVERED_MESSAGE_ID_PENDING" });
    expect((await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).deliveredRfcMessageId).toBeNull();

    const delivered = `<0100-${crypto.randomUUID()}@email.amazonses.com>`;
    state.deliveredMessageId = delivered;
    await runFollowUp(attempt.id);
    const sent = await prisma.message.findUniqueOrThrow({ where: { id: message.id } });
    expect(sent).toMatchObject({ rfcMessageId: message.rfcMessageId, deliveredRfcMessageId: delivered, providerMessageId });
    expect(
      await prisma.auditEvent.count({
        where: { action: "mail.send.delivered_id_recorded", targetId: message.id },
      }),
    ).toBe(1);

    // Once recorded, a rerun neither asks Resend nor changes it.
    const lookUps = state.lookUps;
    state.deliveredMessageId = "<other@email.amazonses.com>";
    await runFollowUp(attempt.id);
    expect(state.lookUps).toBe(lookUps);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).deliveredRfcMessageId).toBe(delivered);
  });

  it("stages nothing for a provider that answers with its id or keeps ours", async () => {
    const { attempt } = await sentAttempt();
    state.sending = fakeResend(`re-${crypto.randomUUID()}`, false);
    await deliverAttempt(ctx, {
      deliveryAttemptId: attempt.id,
      sending: state.sending as SendingProvider,
    });
    expect(
      await prisma.job.count({
        where: { type: "mail.record_delivered_message_id", payload: { path: ["deliveryAttemptId"], equals: attempt.id } },
      }),
    ).toBe(0);
  });

  it("gives up on a value that is not a Message-ID instead of storing it", async () => {
    const { message, attempt } = await sentAttempt();
    state.sending = fakeResend(`re-${crypto.randomUUID()}`);
    await deliverAttempt(ctx, {
      deliveryAttemptId: attempt.id,
      sending: state.sending as SendingProvider,
    });
    state.deliveredMessageId = "not a message id";
    const error = await runFollowUp(attempt.id).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ category: "PERMANENT", code: "DELIVERED_MESSAGE_ID_INVALID" });
    expect((await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).deliveredRfcMessageId).toBeNull();
  });

  it("looks again after the job's own tries ran out, once the provider answers again", async () => {
    const { message, attempt } = await sentAttempt();
    state.sending = fakeResend(`re-${crypto.randomUUID()}`);
    state.deliveredMessageId = null;
    await deliverAttempt(ctx, { deliveryAttemptId: attempt.id, sending: state.sending as SendingProvider });
    // Resend's delivery event came in during the outage, and every look failed.
    await prisma.deliveryAttempt.update({ where: { id: attempt.id }, data: { status: "DELIVERED" } });
    const [first] = await followUps(attempt.id);
    await prisma.job.update({
      where: { id: first.id },
      data: { status: "DEAD_LETTER", deadLetteredAt: new Date(), deadLetterReason: "PROVIDER_LOOKUP_FAILED", lastErrorCode: "PROVIDER_LOOKUP_FAILED" },
    });

    const now = new Date(Date.now() + 60 * 60 * 1000);
    await scheduleDeliveredMessageIdLookUps(testSystemContext(), now);
    expect((await followUps(attempt.id)).map((job) => job.status)).toEqual(["DEAD_LETTER", "PENDING"]);
    // A look is already waiting: the same hour, or the next one, adds none.
    await scheduleDeliveredMessageIdLookUps(testSystemContext(), now);
    await scheduleDeliveredMessageIdLookUps(testSystemContext(), new Date(now.getTime() + 60 * 60 * 1000));
    expect(await followUps(attempt.id)).toHaveLength(2);

    const delivered = `<0100-${crypto.randomUUID()}@email.amazonses.com>`;
    state.deliveredMessageId = delivered;
    await runFollowUp(attempt.id);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).deliveredRfcMessageId).toBe(delivered);
    // Recorded: the sweep leaves it alone from now on.
    await scheduleDeliveredMessageIdLookUps(testSystemContext(), new Date(now.getTime() + 3 * 60 * 60 * 1000));
    expect(await followUps(attempt.id)).toHaveLength(2);
  });

  it("reaches an older send behind more than a batch of covered ones", async () => {
    const now = new Date();
    const accepted = async (minutesAgo: number) => {
      const { message, attempt } = await sentAttempt();
      await prisma.deliveryAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "DELIVERED",
          providerMessageId: `re-${crypto.randomUUID()}`,
          acceptedAt: new Date(now.getTime() - minutesAgo * 60_000),
          completedAt: now,
        },
      });
      return { message, attempt };
    };
    // 51 newer sends whose id was refused as not a Message-ID.
    for (let index = 0; index < 51; index += 1) {
      const { attempt } = await accepted(index + 1);
      await prisma.job.create({
        data: {
          queue: "outbound",
          type: "mail.record_delivered_message_id",
          payload: { deliveryAttemptId: attempt.id },
          correlationId: crypto.randomUUID(),
          idempotencyKey: `record-delivered-message-id:${attempt.id}`,
          status: "DEAD_LETTER",
          lastErrorCode: "DELIVERED_MESSAGE_ID_INVALID",
          deadLetterReason: "DELIVERED_MESSAGE_ID_INVALID",
          deadLetteredAt: now,
        },
      });
    }
    // An older one whose looks failed during an outage, after its event came.
    const { message, attempt } = await accepted(2 * 24 * 60);
    // Other tests' sends may share the sweep: run it until nothing new is due.
    for (let round = 0; round < 10; round += 1) {
      if ((await scheduleDeliveredMessageIdLookUps(testSystemContext(), now)) === 0) break;
    }
    expect((await followUps(attempt.id)).map((job) => job.status)).toEqual(["PENDING"]);

    const delivered = `<0100-${crypto.randomUUID()}@email.amazonses.com>`;
    state.sending = fakeResend("unused");
    state.deliveredMessageId = delivered;
    await runFollowUp(attempt.id);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).deliveredRfcMessageId).toBe(delivered);
  });

  it("looks the id up after a recovered send too, without sending again", async () => {
    const { message, attempt } = await sentAttempt();
    const providerMessageId = `re-${crypto.randomUUID()}`;
    state.sending = fakeResend(providerMessageId);
    state.deliveredMessageId = null;
    // The send's answer was lost; a signed event names the email.
    await prisma.deliveryAttempt.update({
      where: { id: attempt.id },
      data: { status: "UNKNOWN_REQUIRES_REVIEW", startedAt: new Date(), lastErrorCode: "PROVIDER_OUTCOME_AMBIGUOUS", completedAt: new Date() },
    });
    await prisma.providerMailEvent.create({
      data: {
        domainId,
        provider: "resend",
        providerEventId: `evt-${crypto.randomUUID()}`,
        providerMessageId,
        eventType: "email.delivered",
        deliveryStatus: "DELIVERED",
        payloadHash: "b".repeat(64),
        occurredAt: new Date(),
      },
    });
    const sends = state.sends;
    await recoverOutboundDelivery(ctx, {
      deliveryAttemptId: attempt.id,
      providerMessageId,
      sending: state.sending as SendingProvider,
    });
    const jobs = await followUps(attempt.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].runAt.getTime()).toBeLessThanOrEqual(Date.now());

    const delivered = `<0100-${crypto.randomUUID()}@email.amazonses.com>`;
    state.deliveredMessageId = delivered;
    await runFollowUp(attempt.id);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).deliveredRfcMessageId).toBe(delivered);
    expect(state.sends).toBe(sends);
  });
});
