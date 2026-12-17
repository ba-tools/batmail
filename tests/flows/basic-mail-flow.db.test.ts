/**
 * The basic mail flow from start to finish, the way an owner uses it with
 * Resend and no public address: add a Resend key, add a domain, verify it,
 * make an address, receive an email by polling, reply to it, and see the
 * reply delivered. Then the key stops working and the warning shows, and
 * goes once the key works again.
 *
 * Batmail's own Resend code runs unchanged; only Resend itself (the SDK's
 * answers and the raw-email download) and DNS answer from memory. Web
 * steps run as the web login and worker steps as the worker's, on the
 * throwaway loopback Postgres of the guarded migration validation.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

type FakeDomain = {
  id: string;
  name: string;
  status: "not_started" | "pending" | "verified";
  capabilities: { sending: "enabled" | "disabled"; receiving: "enabled" | "disabled" };
  created_at: string;
};
type FakeReceived = { id: string; to: string[]; raw: Uint8Array; created_at: string };
type FakeSent = {
  id: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  headers: Record<string, string>;
  last_event: string;
  created_at: string;
};

/** Resend's side of things, shared by every client the adapter makes. */
const resend = vi.hoisted(() => ({
  domains: new Map<string, FakeDomain>(),
  received: new Map<string, FakeReceived>(),
  sent: new Map<string, FakeSent>(),
  sendKeys: new Map<string, string>(),
  refuseKey: false,
}));

vi.mock("resend", () => {
  const refused = () => ({
    data: null,
    error: { name: "invalid_api_key", statusCode: 401, message: "API key is invalid" },
  });
  const notFound = () => ({ data: null, error: { name: "not_found", statusCode: 404, message: "Not found" } });
  const answer = <T>(data: T) => (resend.refuseKey ? refused() : { data, error: null });
  const records = (domain: FakeDomain) => {
    const status = domain.status === "verified" ? "verified" : "pending";
    return [
      { record: "DKIM", name: "resend._domainkey", type: "TXT", value: "p=fakekey", ttl: "Auto", status },
      { record: "SPF", name: "send", type: "MX", value: "feedback-smtp.example.net", ttl: "Auto", priority: 10, status },
      { record: "SPF", name: "send", type: "TXT", value: "v=spf1 include:example.net ~all", ttl: "Auto", status },
      { record: "Receiving", name: "@", type: "MX", value: "inbound-smtp.example.net", ttl: "Auto", priority: 10, status },
    ];
  };
  const domainView = (domain: FakeDomain) => ({
    object: "domain",
    ...domain,
    region: "us-east-1",
    records: records(domain),
  });

  class Resend {
    domains = {
      async list() {
        return answer({
          object: "list",
          has_more: false,
          data: [...resend.domains.values()].map((domain) => ({ ...domain, region: "us-east-1" })),
        });
      },
      async create(payload: { name: string; capabilities: FakeDomain["capabilities"] }) {
        if (resend.refuseKey) return refused();
        const domain: FakeDomain = {
          id: `rd-${crypto.randomUUID()}`,
          name: payload.name,
          status: "not_started",
          capabilities: payload.capabilities,
          created_at: new Date().toISOString(),
        };
        resend.domains.set(domain.id, domain);
        return answer(domainView(domain));
      },
      async get(id: string) {
        const domain = resend.domains.get(id);
        if (resend.refuseKey) return refused();
        return domain ? answer(domainView(domain)) : notFound();
      },
      async update(input: { id: string; capabilities: FakeDomain["capabilities"] }) {
        const domain = resend.domains.get(input.id);
        if (resend.refuseKey) return refused();
        if (!domain) return notFound();
        domain.capabilities = input.capabilities;
        return answer({ object: "domain", id: domain.id });
      },
      async verify(id: string) {
        const domain = resend.domains.get(id);
        if (resend.refuseKey) return refused();
        if (!domain) return notFound();
        // DNS answers with every record (below), so Resend finds them.
        domain.status = "verified";
        return answer({ object: "domain", id });
      },
      async remove(id: string) {
        resend.domains.delete(id);
        return answer({ object: "domain", id, deleted: true });
      },
    };

    emails = {
      receiving: {
        async get(id: string) {
          const email = resend.received.get(id);
          if (resend.refuseKey) return refused();
          if (!email) return notFound();
          return answer({
            object: "email",
            id,
            to: email.to,
            cc: [],
            bcc: [],
            reply_to: [],
            received_for: email.to,
            from: "ada@example.net",
            created_at: email.created_at,
            subject: "",
            html: null,
            text: null,
            headers: {},
            message_id: `<${id}@example.net>`,
            attachments: [],
            raw: {
              download_url: `https://raw.resend.example/${id}`,
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            },
          });
        },
        async list(options: { limit: number; after?: string }) {
          const all = [...resend.received.values()]
            .sort((a, b) => b.created_at.localeCompare(a.created_at))
            .map((email) => ({ id: email.id, to: email.to, cc: [], bcc: [], received_for: email.to, created_at: email.created_at }));
          const start = options.after ? all.findIndex((item) => item.id === options.after) + 1 : 0;
          return answer({
            object: "list",
            has_more: start + options.limit < all.length,
            data: all.slice(start, start + options.limit),
          });
        },
      },
      async send(
        message: { from: string; to: string[]; cc?: string[]; bcc?: string[]; subject: string; headers?: Record<string, string> },
        options: { idempotencyKey: string },
      ) {
        if (resend.refuseKey) return refused();
        // The same key within a day returns the same email.
        const existing = resend.sendKeys.get(options.idempotencyKey);
        if (existing) return answer({ id: existing });
        const id = crypto.randomUUID();
        resend.sendKeys.set(options.idempotencyKey, id);
        resend.sent.set(id, {
          id,
          from: message.from,
          to: message.to,
          cc: message.cc ?? [],
          bcc: message.bcc ?? [],
          subject: message.subject,
          headers: message.headers ?? {},
          last_event: "sent",
          created_at: new Date().toISOString(),
        });
        return answer({ id });
      },
      async get(id: string) {
        const email = resend.sent.get(id);
        if (resend.refuseKey) return refused();
        if (!email) return notFound();
        return answer({
          object: "email",
          id,
          from: email.from,
          to: email.to,
          cc: email.cc,
          bcc: email.bcc,
          reply_to: [],
          subject: email.subject,
          created_at: email.created_at,
          last_event: email.last_event,
          message_id: `<${id}@email.amazonses.example>`,
        });
      },
    };

    webhooks = {
      async list() {
        return answer({ object: "list", has_more: false, data: [] });
      },
    };
  }
  return { Resend };
});

// No public address, so no webhooks: mail is fetched by polling.
vi.mock("@/platform/config/web-environment", () => ({
  getWebEnvironment: () => ({ webhookBaseUrl: null, cloudflareDns: null }),
}));

// DNS answers with every record a provider asked for.
vi.mock("@/modules/domains/infrastructure/record-lookup", async (original) => {
  const actual = await original<typeof import("@/modules/domains/infrastructure/record-lookup")>();
  return {
    ...actual,
    findDnsHost: async () => null,
    lookUpRecords: async (_domain: string, records: readonly unknown[]) =>
      records.map(() => ({ status: "FOUND" as const, value: null })),
  };
});

const objects = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock("@/platform/storage/mail-objects", async (original) => {
  const actual = await original<typeof import("@/platform/storage/mail-objects")>();
  return {
    ...actual,
    configuredMailBucket: (bucket: string) => `flow-${bucket}`,
    async putMailObject(input: { bucket: string; key: string; bytes: Uint8Array }) {
      objects.set(`${input.bucket}/${input.key}`, new Uint8Array(input.bytes));
    },
    async readMailObject(input: { bucket: string; key: string }) {
      const bytes = objects.get(`${input.bucket}/${input.key}`);
      if (!bytes) throw new Error("NoSuchKey");
      return bytes;
    },
    async deleteMailObject(input: { bucket: string; key: string }) {
      objects.delete(`${input.bucket}/${input.key}`);
    },
    async headMailObject(input: { bucket: string; key: string }) {
      const bytes = objects.get(`${input.bucket}/${input.key}`);
      return bytes ? { size: bytes.byteLength } : null;
    },
    async listMailObjects() {
      return [];
    },
  };
});

import { prisma } from "@/platform/db/prisma";
import { claimJob, completeJob, failJob } from "@/platform/jobs/infrastructure/job-queue";
import { workerContext } from "@/platform/context";
import { WorkerJobError } from "@/platform/jobs/domain/job-contracts";
import { handleWorkerJob } from "@/worker/handlers";
import { createProviderConnection } from "@/modules/providers/infrastructure/provider-connections";
import { scheduleKeyChecks } from "@/modules/providers/infrastructure/key-checks";
import { createDomainControl } from "@/modules/domains/infrastructure/domain-control";
import { verifyDomainOrRestore } from "@/modules/domains/infrastructure/domain-lifecycle";
import { createManagedAddress } from "@/modules/addresses/infrastructure/managed-addresses";
import {
  scheduleMailFetches,
  scheduleVerificationChecks,
} from "@/modules/maintenance/infrastructure/reconciliation-scheduler";
import { createDraft, queueDraft, saveDraft } from "@/modules/drafts/infrastructure/draft-service";
import { scheduleDeliveryStatusChecks } from "@/modules/outbound/infrastructure/delivery-status-checks";
import { listHealthWarnings } from "@/modules/operations";
import { buildRawEmail } from "../providers/support/mime";
import { testContext } from "../support/context";

const ctx = testContext();
const MINUTE = 60_000;

/** Runs every job that is due by `now`, as the worker would, until none is left. */
async function runDueJobs(now = new Date()) {
  const ran: string[] = [];
  for (let index = 0; index < 50; index += 1) {
    const job = await claimJob({
      queues: ["inbound", "outbound", "maintenance"],
      leaseOwner: "flow-test",
      leaseMs: MINUTE,
      now,
    });
    if (!job) return ran;
    ran.push(job.type);
    const jobCtx = workerContext(job.correlationId ?? crypto.randomUUID());
    try {
      await handleWorkerJob(jobCtx, job);
      await completeJob(jobCtx, job);
    } catch (error) {
      await failJob(jobCtx, job, {
        category: error instanceof WorkerJobError ? error.category : "TRANSIENT",
        code: error instanceof WorkerJobError ? error.code : "JOB_EXECUTION_FAILED",
      });
    }
  }
  throw new Error("jobs kept coming");
}

describe("the basic mail flow with Resend, by polling", () => {
  const run = crypto.randomBytes(4).toString("hex");
  const domainName = `${run}.flow.example`;
  const address = `hello@${domainName}`;
  let connectionId = "";
  let domainId = "";
  let accountId = "";
  let receivedMessageId = "";
  const realFetch = globalThis.fetch;

  beforeAll(() => {
    // Resend's raw-email links; everything else is untouched.
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const prefix = "https://raw.resend.example/";
      if (!url.startsWith(prefix)) return realFetch(input, init);
      const email = resend.received.get(url.slice(prefix.length));
      return email ? new Response(Buffer.from(email.raw), { status: 200 }) : new Response("gone", { status: 404 });
    });
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("adds a Resend key, checking it first", async () => {
    resend.refuseKey = true;
    await expect(
      createProviderConnection(ctx, { provider: "resend", name: "Refused", secret: "re_refused_key" }),
    ).rejects.toThrow();
    resend.refuseKey = false;

    const connection = await createProviderConnection(ctx, {
      provider: "resend",
      name: `Resend ${run}`,
      secret: "re_flow_test_key",
      makeDefault: true,
    });
    connectionId = (connection as { id: string }).id;
    expect(await prisma.providerConnection.findUniqueOrThrow({ where: { id: connectionId } })).toMatchObject({
      status: "ACTIVE",
      provider: "resend",
    });
  });

  it("adds the domain at Resend and shows the records to publish", async () => {
    await createDomainControl(ctx, {
      name: domainName,
      receiving: { provider: "resend", connectionId },
      sending: { provider: "resend", connectionId },
    });
    const domain = await prisma.domain.findFirstOrThrow({ where: { name: domainName, lifecycle: "ACTIVE" } });
    domainId = domain.id;
    expect(domain.verified).toBe(false);
    expect([...resend.domains.values()].map((item) => item.name)).toContain(domainName);
    const records = await prisma.domainDnsRecord.findMany({ where: { domainId } });
    expect(records.map((record) => record.type).sort()).toEqual(["MX", "MX", "TXT", "TXT"]);
    // Polling only: no webhook was made.
    expect(await prisma.domainProviderSetup.findFirstOrThrow({ where: { domainId } })).toMatchObject({ webhookId: null });
  });

  it("verifies once the records are published", async () => {
    await verifyDomainOrRestore(ctx, domainId);
    await scheduleVerificationChecks(ctx);
    await runDueJobs();
    expect(await prisma.domain.findUniqueOrThrow({ where: { id: domainId } })).toMatchObject({ verified: true });
  });

  it("makes an address", async () => {
    const created = await createManagedAddress(ctx, { localpart: "hello", domain: domainName, displayName: "Hello" });
    accountId = (created as { id: string }).id;
    expect(await prisma.account.findUniqueOrThrow({ where: { id: accountId } })).toMatchObject({
      emailAddress: address,
      isActive: true,
    });
  });

  it("receives an email by polling Resend", async () => {
    const id = crypto.randomUUID();
    resend.received.set(id, {
      id,
      to: [address],
      created_at: new Date().toISOString(),
      raw: buildRawEmail({
        from: "Ada <ada@example.net>",
        to: [address],
        subject: "Hello from Ada",
        messageId: `<${id}@example.net>`,
        text: "Is this working?",
      }),
    });
    await scheduleMailFetches(ctx, MINUTE);
    const ran = await runDueJobs();
    expect(ran).toContain("mail.catch_up_domain");

    const items = await prisma.mailboxItem.findMany({
      where: { accountId, message: { direction: "INBOUND", subject: "Hello from Ada" } },
      include: { message: { select: { id: true, status: true } } },
    });
    expect(items.map((item) => [item.folder, item.message.status])).toEqual([["INBOX", "READY"]]);
    receivedMessageId = items[0].message.id;

    // The next look finds nothing new and stores no second copy.
    await scheduleMailFetches(ctx, MINUTE, new Date(Date.now() + 2 * MINUTE));
    await runDueJobs(new Date(Date.now() + 2 * MINUTE));
    expect(await prisma.mailboxItem.count({ where: { accountId, message: { direction: "INBOUND" } } })).toBe(1);
  });

  it("replies, sends through Resend, and shows the reply delivered", async () => {
    const draft = await createDraft(ctx, { accountId, mode: "reply", parentMessageId: receivedMessageId });
    const saved = await saveDraft(ctx, {
      draftId: draft.id,
      expectedRevision: draft.revision,
      accountId,
      subject: draft.subject ?? "Re: Hello from Ada",
      text: "Yes, it works.",
      recipients: [{ type: "TO", address: "ada@example.net" }],
    });
    const queued = await queueDraft(ctx, { draftId: saved.id, expectedRevision: saved.revision });
    await runDueJobs();

    const [sent] = [...resend.sent.values()];
    expect(sent).toMatchObject({ to: ["ada@example.net"], subject: "Re: Hello from Ada" });
    expect(sent.headers["In-Reply-To"]).toBeTruthy();
    const attempt = await prisma.deliveryAttempt.findFirstOrThrow({ where: { messageId: queued.messageId } });
    expect(attempt).toMatchObject({ status: "ACCEPTED", providerMessageId: sent.id });
    // The reply sits in the same conversation as the email it answers.
    const [reply, original] = await Promise.all([
      prisma.message.findUniqueOrThrow({ where: { id: queued.messageId } }),
      prisma.message.findUniqueOrThrow({ where: { id: receivedMessageId } }),
    ]);
    expect(reply.threadId).toBe(original.threadId);

    // Resend delivers it; the next look at its record says so.
    sent.last_event = "delivered";
    const later = new Date(Date.now() + 2 * MINUTE);
    await scheduleDeliveryStatusChecks(ctx, MINUTE, later);
    await runDueJobs(later);
    expect(await prisma.deliveryAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).toMatchObject({
      status: "DELIVERED",
    });
  });

  it("warns when the key stops working, and clears the warning once it works again", async () => {
    expect(await listHealthWarnings(ctx)).toEqual([]);
    resend.refuseKey = true;
    const later = new Date(Date.now() + 2 * 60 * MINUTE);
    await scheduleKeyChecks(ctx, later);
    await scheduleMailFetches(ctx, MINUTE, later);
    await runDueJobs(later);
    const warnings = await listHealthWarnings(ctx);
    // The key is the cause: fetching for the domain stays quiet behind it.
    expect(warnings).toEqual([
      expect.objectContaining({ kind: "provider_key", connectionId, code: "RESEND_INVALID_API_KEY" }),
    ]);

    resend.refuseKey = false;
    const fixed = new Date(Date.now() + 4 * 60 * MINUTE);
    await scheduleKeyChecks(ctx, fixed);
    await scheduleMailFetches(ctx, MINUTE, fixed);
    await runDueJobs(fixed);
    expect(await listHealthWarnings(ctx)).toEqual([]);
  });
});
