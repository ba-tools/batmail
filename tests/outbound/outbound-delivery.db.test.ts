/**
 * Sending under pressure, through the worker's own send job: one request
 * for every To, Cc and Bcc address; workers racing on one attempt send
 * under one key and record one acceptance; a late loser can't undo it; a
 * provider timeout is retried inside the idempotency window with the same
 * key; an outcome nobody can know is held for review and never resent, and
 * recovered only from a signed event plus a live look-up. Runs on the
 * throwaway loopback Postgres of the guarded migration validation; the
 * provider is in memory.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProviderSendError,
  type FrozenOutboundMessage,
  type ProviderSendRecord,
  type SendingProvider,
} from "@/platform/email-providers/capabilities";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const state = vi.hoisted(() => ({ sending: null as unknown }));

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `outbound-${bucket}`,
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
import { recordDeliveryEvent } from "@/modules/outbound/infrastructure/delivery-events";
import { recoverOutboundDelivery } from "@/modules/outbound/infrastructure/delivery-recovery";
import { credentialPurposeFor } from "@/platform/email-providers/registry";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { testContext } from "../support/context";

const ctx = testContext();
const WINDOW_MS = 24 * 60 * 60 * 1000;

type Step =
  | { kind: "accept" }
  /** Answers with a server error before taking the email: safe to retry. */
  | { kind: "unavailable"; waitFor?: Promise<void> }
  /** Takes the email, then the answer never arrives. */
  | { kind: "answer-lost"; waitFor?: Promise<void> };

/** A provider that keeps an email per idempotency key, as Resend does inside its window. */
function fakeProvider() {
  const byKey = new Map<string, { id: string; message: FrozenOutboundMessage; createdAt: Date }>();
  const calls: Array<{ key: string; message: FrozenOutboundMessage }> = [];
  const script: Step[] = [];
  let lookUpOverride: ((record: ProviderSendRecord) => ProviderSendRecord | null) | null = null;
  const provider: SendingProvider = {
    provider: "resend",
    idempotencyWindowMs: WINDOW_MS,
    reportsDeliveredMessageIdLater: true,
    async send(message, key) {
      calls.push({ key, message });
      const step = script.shift() ?? { kind: "accept" };
      if ("waitFor" in step && step.waitFor) await step.waitFor;
      if (step.kind === "unavailable") {
        throw new ProviderSendError("TRANSIENT", "provider_unavailable");
      }
      const email = byKey.get(key) ?? { id: `re_${crypto.randomUUID()}`, message, createdAt: new Date() };
      byKey.set(key, email);
      if (step.kind === "answer-lost") throw new Error("socket closed");
      return { providerMessageId: email.id };
    },
    async lookUp(id) {
      const email = [...byKey.values()].find((candidate) => candidate.id === id);
      if (!email) return null;
      const record: ProviderSendRecord = {
        providerMessageId: email.id,
        from: email.message.from,
        to: email.message.to,
        cc: email.message.cc,
        bcc: email.message.bcc,
        replyTo: email.message.replyTo,
        subject: email.message.subject,
        createdAt: email.createdAt,
        lastEvent: "delivered",
        deliveredMessageId: null,
      };
      return lookUpOverride ? lookUpOverride(record) : record;
    },
  };
  return {
    provider,
    calls,
    script,
    /** Emails the provider actually made. */
    emails: () => byKey.size,
    idOf: (key: string) => byKey.get(key)?.id ?? null,
    lookUpAs(change: ((record: ProviderSendRecord) => ProviderSendRecord | null) | null) {
      lookUpOverride = change;
    },
  };
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

describe("sending through the worker", () => {
  const run = crypto.randomBytes(4).toString("hex");
  const domainName = `${run}.outbound.example`;
  let connectionId = "";
  let domainId = "";
  let accountId = "";
  let fake = fakeProvider();

  beforeAll(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    connectionId = (
      await prisma.$transaction(async (transaction) => {
        const created = await transaction.providerConnection.create({
          data: {
            provider: "resend",
            name: `Outbound ${run}`,
            capabilities: ["receiving", "sending", "domain_setup"],
            checkedAt: new Date(),
          },
        });
        const vaultItemId = await createVaultItem(transaction, ctx, {
          purpose: credentialPurposeFor("resend"),
          plaintext: "re_outbound_key",
        });
        await transaction.providerConnectionCredential.create({
          data: { connectionId: created.id, vaultItemId, verifiedAt: new Date() },
        });
        return created;
      })
    ).id;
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

  beforeEach(() => {
    fake = fakeProvider();
    state.sending = fake.provider;
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  const everyone = {
    TO: ["ada@example.net", "grace@example.net"],
    CC: ["linus@example.org"],
    BCC: ["margaret@example.com"],
    REPLY_TO: [`team@${domainName}`],
  } as const;

  /** A frozen, ready outbound message and its queued attempt, as the composer leaves them. */
  async function queuedSend(input: { startedAt?: Date; status?: "QUEUED" | "SENDING" } = {}) {
    const thread = await prisma.thread.create({ data: {} });
    const message = await prisma.message.create({
      data: {
        threadId: thread.id,
        sendingAccountId: accountId,
        direction: "OUTBOUND",
        status: "STAGING",
        provider: "resend",
        fromAddress: `me@${domainName}`,
        subject: `Plans ${crypto.randomUUID()}`,
        textBody: "See you on Monday.",
        rfcMessageId: `<${crypto.randomUUID()}@${domainName}>`,
      },
    });
    for (const [type, addresses] of Object.entries(everyone)) {
      for (const [ordinal, address] of addresses.entries()) {
        await prisma.messageRecipient.create({
          data: {
            messageId: message.id,
            type: type as keyof typeof everyone,
            address,
            normalizedAddress: address,
            ordinal,
          },
        });
      }
    }
    await prisma.message.update({ where: { id: message.id }, data: { status: "READY", readyAt: new Date() } });
    const attempt = await prisma.deliveryAttempt.create({
      data: {
        messageId: message.id,
        attemptNumber: 1,
        status: input.status ?? "QUEUED",
        provider: "resend",
        connectionId,
        providerIdempotencyKey: `batmail-${crypto.randomUUID()}`,
        requestHash: "a".repeat(64),
        startedAt: input.startedAt,
      },
    });
    return { message, attempt };
  }

  function sendJob(deliveryAttemptId: string) {
    return handleWorkerJob(ctx, {
      id: crypto.randomUUID(),
      correlationId: crypto.randomUUID(),
      queue: "outbound",
      type: "mail.send_message",
      payload: { deliveryAttemptId },
      attemptCount: 1,
      maxAttempts: 8,
      idempotencyKey: `send:${deliveryAttemptId}`,
      leaseOwner: "outbound",
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
  }

  async function failureOf(promise: Promise<unknown>) {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(WorkerJobError);
    return error as WorkerJobError;
  }

  function attemptOf(id: string) {
    return prisma.deliveryAttempt.findUniqueOrThrow({ where: { id } });
  }

  function acceptances(messageId: string) {
    return prisma.auditEvent.count({ where: { action: "mail.send.accepted", targetId: messageId } });
  }

  function lookUps(deliveryAttemptId: string) {
    return prisma.job.count({
      where: { type: "mail.record_delivered_message_id", payload: { path: ["deliveryAttemptId"], equals: deliveryAttemptId } },
    });
  }

  it("sends one request to every To, Cc and Bcc address, with Reply-To, and records it once", async () => {
    const { message, attempt } = await queuedSend();
    await sendJob(attempt.id);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].message).toMatchObject({
      from: `me@${domainName}`,
      to: everyone.TO,
      cc: everyone.CC,
      bcc: everyone.BCC,
      replyTo: everyone.REPLY_TO,
    });
    // Bcc addresses travel only in the envelope, never in a header.
    expect(JSON.stringify(fake.calls[0].message.headers)).not.toContain("margaret@example.com");
    const accepted = await attemptOf(attempt.id);
    expect(accepted).toMatchObject({ status: "ACCEPTED", providerMessageId: fake.idOf(attempt.providerIdempotencyKey) });
    expect(await acceptances(message.id)).toBe(1);
    // Once accepted, a repeat of the job does nothing.
    await sendJob(attempt.id);
    expect(fake.calls).toHaveLength(1);
  });

  it("lets workers racing on one attempt send under one key, and records one acceptance", async () => {
    const { message, attempt } = await queuedSend();
    await Promise.all([sendJob(attempt.id), sendJob(attempt.id), sendJob(attempt.id)]);
    expect(new Set(fake.calls.map((call) => call.key))).toEqual(new Set([attempt.providerIdempotencyKey]));
    expect(fake.emails()).toBe(1);
    expect(await attemptOf(attempt.id)).toMatchObject({ status: "ACCEPTED" });
    expect(await acceptances(message.id)).toBe(1);
    expect(await lookUps(attempt.id)).toBe(1);
  });

  it.each(["unavailable", "answer-lost"] as const)(
    "keeps an acceptance when a racing worker's own call ends later as %s",
    async (kind) => {
      const { message, attempt } = await queuedSend();
      const late = gate();
      fake.script.push({ kind, waitFor: late.opened });
      const loser = failureOf(sendJob(attempt.id));
      // The loser is at the provider; another worker gets the answer first.
      await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
      await sendJob(attempt.id);
      expect(await attemptOf(attempt.id)).toMatchObject({ status: "ACCEPTED" });
      late.open();
      await loser;
      const after = await attemptOf(attempt.id);
      expect(after).toMatchObject({ status: "ACCEPTED", providerMessageId: fake.idOf(attempt.providerIdempotencyKey) });
      expect(after.completedAt).not.toBeNull();
      // The loser's retry finds the send done.
      await sendJob(attempt.id);
      expect(fake.calls).toHaveLength(2);
      expect(fake.emails()).toBe(1);
      expect(await acceptances(message.id)).toBe(1);
    },
  );

  it("retries a provider that timed out inside its window, with the same key, and makes one email", async () => {
    const { message, attempt } = await queuedSend();
    fake.script.push({ kind: "unavailable" });
    const failure = await failureOf(sendJob(attempt.id));
    expect(failure.category).toBe("TRANSIENT");
    const waiting = await attemptOf(attempt.id);
    expect(waiting).toMatchObject({ status: "SENDING", lastErrorCode: "provider_unavailable", completedAt: null });
    const startedAt = waiting.startedAt;
    expect(startedAt).not.toBeNull();

    await sendJob(attempt.id);
    expect(fake.calls.map((call) => call.key)).toEqual([attempt.providerIdempotencyKey, attempt.providerIdempotencyKey]);
    expect(fake.emails()).toBe(1);
    const accepted = await attemptOf(attempt.id);
    expect(accepted).toMatchObject({ status: "ACCEPTED" });
    // The window is counted from the first try.
    expect(accepted.startedAt).toEqual(startedAt);
    expect(await acceptances(message.id)).toBe(1);
  });

  it("holds a send for review once its window has passed, without calling the provider", async () => {
    const { attempt } = await queuedSend({ status: "SENDING", startedAt: new Date(Date.now() - WINDOW_MS - 60_000) });
    const failure = await failureOf(sendJob(attempt.id));
    expect(failure).toMatchObject({ category: "PERMANENT", code: "IDEMPOTENCY_WINDOW_EXPIRED" });
    expect(fake.calls).toHaveLength(0);
    expect(await attemptOf(attempt.id)).toMatchObject({ status: "UNKNOWN_REQUIRES_REVIEW" });
  });

  it("holds an unknowable outcome for review, never resends it, and recovers it only from a signed event and a live look-up", async () => {
    const { message, attempt } = await queuedSend();
    fake.script.push({ kind: "answer-lost" });
    const failure = await failureOf(sendJob(attempt.id));
    expect(failure).toMatchObject({ category: "PERMANENT", code: "PROVIDER_OUTCOME_AMBIGUOUS" });
    expect(await attemptOf(attempt.id)).toMatchObject({ status: "UNKNOWN_REQUIRES_REVIEW", providerMessageId: null });
    // The email did land; the job, run again, still never sends it twice.
    expect(fake.emails()).toBe(1);
    expect((await failureOf(sendJob(attempt.id))).code).toBe("DELIVERY_ATTEMPT_ENDED");
    expect(fake.calls).toHaveLength(1);

    const providerMessageId = fake.idOf(attempt.providerIdempotencyKey)!;
    const recover = () => recoverOutboundDelivery(ctx, { deliveryAttemptId: attempt.id, providerMessageId, sending: fake.provider });
    // A look-up alone is not enough.
    await expect(recover()).rejects.toMatchObject({ code: "SIGNED_PROVIDER_EVENT_NOT_FOUND" });

    await recordDeliveryEvent(ctx, {
      domainId,
      provider: "resend",
      payloadHash: "b".repeat(64),
      event: {
        providerEventId: `evt-${crypto.randomUUID()}`,
        providerMessageId,
        eventType: "email.delivered",
        status: "DELIVERED",
        occurredAt: new Date(),
      },
    });
    // Nor is a signed event the provider can't confirm, or one for another email.
    fake.lookUpAs(() => null);
    await expect(recover()).rejects.toMatchObject({ code: "PROVIDER_EMAIL_LOOKUP_FAILED" });
    fake.lookUpAs((record) => ({ ...record, bcc: [] }));
    await expect(recover()).rejects.toMatchObject({ code: "PROVIDER_EMAIL_IDENTITY_MISMATCH" });
    expect(await attemptOf(attempt.id)).toMatchObject({ status: "UNKNOWN_REQUIRES_REVIEW" });

    fake.lookUpAs(null);
    await expect(recover()).resolves.toMatchObject({ status: "DELIVERED" });
    expect(await attemptOf(attempt.id)).toMatchObject({ status: "DELIVERED", providerMessageId });
    expect(await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).toMatchObject({ providerMessageId });
    expect(fake.calls).toHaveLength(1);
    expect(
      await prisma.auditEvent.count({ where: { action: "mail.delivery.recovered", targetId: message.id } }),
    ).toBe(1);
  });
});
