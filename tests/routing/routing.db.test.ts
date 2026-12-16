/**
 * Routing. Mail arriving through the real inbound pipeline goes where
 * the domain's rules, addresses, aliases and catch-all say; a rule can sort
 * it, reject it, or forward it (sent through the normal send path, with the
 * forwarding-loop guard); the owner's changes are checked and audited.
 * Runs on the throwaway loopback Postgres of the guarded migration
 * validation; storage and the provider are in memory.
 */
import crypto from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const objects = vi.hoisted(() => new Map<string, Uint8Array>());

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `routing-${bucket}`,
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
  async headMailObject() {
    return null;
  },
  async listMailObjects() {
    return [];
  },
}));

vi.mock("@/platform/config/web-environment", () => ({
  getWebEnvironment: () => ({ webhookBaseUrl: "https://hooks.routing.example" }),
}));

import type { RequestContext } from "@/platform/context";
import { getInstallId } from "@/platform/config/install";
import { prisma } from "@/platform/db/prisma";
import { ingestInboundEmail } from "@/modules/inbound/infrastructure/inbound-pipeline";
import { deliverAttempt } from "@/modules/outbound/infrastructure/deliver-attempt";
import { forwardMessage } from "@/modules/routing/infrastructure/forward-message";
import {
  addAlias,
  createRule,
  readRouting,
  removeAlias,
  reorderRules,
  RoutingError,
  setCatchAll,
  tryRoute,
  updateRule,
  type RuleInput,
} from "@/modules/routing/infrastructure/routing-admin";
import { FORWARD_HEADER, forwardMark } from "@/modules/routing/domain/routing";
import {
  createManagedAddress,
  ManagedAddressNameIsAliasError,
} from "@/modules/addresses/infrastructure/managed-addresses";
import { deleteDomain, describeDomainLifecycle } from "@/modules/domains/infrastructure/domain-lifecycle";
import type { FrozenOutboundMessage, ReceivingProvider } from "@/platform/email-providers/capabilities";
import { buildRawEmail, type MimeEmail } from "../providers/support/mime";
import { testContext } from "../support/context";

const ctx = testContext();

type Fixture = {
  connectionId: string;
  domainId: string;
  domainName: string;
  hello: string;
  sales: string;
};

async function fixture(label: string): Promise<Fixture> {
  const run = crypto.randomBytes(4).toString("hex");
  const domainName = `${label}-${run}.example.com`;
  const connection = await prisma.providerConnection.create({
    data: {
      provider: "resend",
      name: `Resend ${run}`,
      capabilities: ["receiving", "sending", "domain_setup"],
      checkedAt: new Date(),
    },
  });
  const domainId = (
    await prisma.domain.create({
      data: {
        name: domainName,
        receivingConnectionId: connection.id,
        sendingConnectionId: connection.id,
        receivingEnabled: true,
        sendingEnabled: true,
        verified: true,
        verificationStatus: "VERIFIED",
      },
    })
  ).id;
  const account = async (local: string, displayName: string | null = null) =>
    (
      await prisma.account.create({
        data: { domainId, emailAddress: `${local}@${domainName}`, displayName },
      })
    ).id;
  return {
    connectionId: connection.id,
    domainId,
    domainName,
    hello: await account("hello", "Bat Labs"),
    sales: await account("sales"),
  };
}

const rawMail = new Map<string, { bytes: Uint8Array; to: string[] }>();
const acknowledged: string[] = [];

const receiving: ReceivingProvider = {
  provider: "resend",
  maxRawBytes: 40 * 1024 * 1024,
  trustedAuthServIds: [],
  async fetchRaw(notice: { providerMessageId: string }) {
    const mail = rawMail.get(notice.providerMessageId)!;
    return {
      providerMessageId: notice.providerMessageId,
      bytes: mail.bytes,
      receivedAt: new Date(),
      envelopeRecipients: mail.to,
      verdict: null,
    };
  },
  async acknowledge(notice: { providerMessageId: string }) {
    acknowledged.push(notice.providerMessageId);
  },
  async listRecent() {
    return { notices: [] };
  },
} as unknown as ReceivingProvider;

/** One email through the real pipeline, to the envelope recipients given. */
async function deliver(
  ctx: RequestContext,
  f: Fixture,
  to: string[],
  email: Partial<MimeEmail> = {},
  from: ReceivingProvider = receiving,
) {
  const id = `re-${crypto.randomUUID()}`;
  rawMail.set(id, {
    to,
    bytes: buildRawEmail({
      from: "Anna Lindqvist <anna@lindqvist.example>",
      to,
      subject: "Hello",
      messageId: `<${crypto.randomUUID()}@lindqvist.example>`,
      text: "Hello there.",
      ...email,
    }),
  });
  const result = await ingestInboundEmail(ctx, {
    domainId: f.domainId,
    connectionId: f.connectionId,
    provider: "resend",
    providerMessageId: id,
    providerEventId: `evt-${id}`,
    payloadHash: crypto.createHash("sha256").update(id).digest("hex"),
    source: "webhook",
    notice: { providerMessageId: id, recipients: to },
    receiving: from,
    scanner: {
      scan: async (bytes: Uint8Array) =>
        new TextDecoder().decode(bytes).includes("EICAR")
          ? { status: "INFECTED" as const, detailCode: "MALWARE_DETECTED" }
          : { status: "CLEAN" as const, detailCode: null },
    },
  });
  return { id, result };
}

async function items(messageId: string) {
  return prisma.mailboxItem.findMany({
    where: { messageId },
    orderBy: { accountId: "asc" },
    select: { accountId: true, folder: true, labels: true },
  });
}

function rule(overrides: Partial<RuleInput>): RuleInput {
  return {
    enabled: true,
    matchRecipient: null,
    matchFrom: null,
    matchSubject: null,
    action: "DELIVER",
    accountId: null,
    forwardTo: null,
    label: null,
    skipInbox: false,
    ...overrides,
  };
}

async function refused(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RoutingError) return error.code;
    throw error;
  }
  return null;
}

describe("routing arriving mail", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture("deliver");
  });

  it("one email to two domains on the same account reaches both, and a domain elsewhere gets nothing", async () => {
    const beside = await fixture("beside");
    const elsewhere = await fixture("elsewhere");
    await prisma.domain.update({ where: { id: beside.domainId }, data: { receivingConnectionId: f.connectionId, sendingConnectionId: f.connectionId } });
    const to = [`hello@${f.domainName}`, `sales@${beside.domainName}`, `hello@${elsewhere.domainName}`];
    const shared = { ...receiving, fetchRaw: receiving.fetchRaw, accountInbox: true };
    const { result } = await deliver(ctx, f, to, {}, shared);
    expect(result).toMatchObject({ status: "imported" });
    const { messageId } = result as { messageId: string };
    expect((await items(messageId)).map((item) => item.accountId).sort()).toEqual([f.hello, beside.sales].sort());

    // Nobody here on the first domain: the second still gets it.
    const second = await deliver(ctx, f, [`nobody@${f.domainName}`, `hello@${beside.domainName}`], {}, shared);
    expect(second.result).toMatchObject({ status: "imported" });
    expect((await items((second.result as { messageId: string }).messageId)).map((item) => item.accountId)).toEqual([beside.hello]);

    // Mail from before the second domain started receiving isn't for it.
    await prisma.domain.update({
      where: { id: beside.domainId },
      data: { receivingSince: new Date(Date.now() + 60_000) },
    });
    const third = await deliver(ctx, f, to, {}, shared);
    expect((await items((third.result as { messageId: string }).messageId)).map((item) => item.accountId)).toEqual([f.hello]);
  });

  it("an alias lands in its address; a name nobody has waits, until the catch-all takes it", async () => {
    await addAlias(testContext(), f.hello, "Hi");
    const byAlias = await deliver(ctx, f, [`hi@${f.domainName}`]);
    expect(byAlias.result.status).toBe("imported");
    const aliased = byAlias.result as { messageId: string };
    expect(await items(aliased.messageId)).toEqual([{ accountId: f.hello, folder: "INBOX", labels: [] }]);

    const unknown = await deliver(ctx, f, [`nobody@${f.domainName}`]);
    expect(unknown.result).toEqual({ status: "unmatched" });
    expect(acknowledged).not.toContain(unknown.id);

    await setCatchAll(testContext(), f.domainId, f.sales);
    const caught = await deliver(ctx, f, [`nobody@${f.domainName}`]);
    expect(await items((caught.result as { messageId: string }).messageId)).toEqual([
      { accountId: f.sales, folder: "INBOX", labels: [] },
    ]);
    await setCatchAll(testContext(), f.domainId, null);
    expect((await deliver(ctx, f, [`nobody@${f.domainName}`])).result).toEqual({ status: "unmatched" });

    const audit = await prisma.auditEvent.findMany({
      where: { action: { startsWith: "routing." } },
      orderBy: { createdAt: "asc" },
      select: { action: true },
    });
    expect(audit.map((event) => event.action)).toEqual([
      "routing.alias.create",
      "routing.catch_all.set",
      "routing.catch_all.clear",
    ]);
  });

  it("a rule sorts: a label, and past the Inbox to Archive", async () => {
    await createRule(
      testContext(),
      f.domainId,
      rule({ matchFrom: "newsletter", label: "News", skipInbox: true }),
    );
    const news = await deliver(ctx, f, [`hello@${f.domainName}`], {
      from: "Shop Newsletter <newsletter@shop.example>",
    });
    expect(await items((news.result as { messageId: string }).messageId)).toEqual([
      { accountId: f.hello, folder: "ARCHIVE", labels: ["News"] },
    ]);
  });

  it("a rule rejects: nothing kept, the receipt settled and the provider told, audited", async () => {
    const reject = await createRule(
      testContext(),
      f.domainId,
      rule({ action: "REJECT", matchSubject: "casino" }),
    );
    const { id, result } = await deliver(ctx, f, [`hello@${f.domainName}`], { subject: "Online CASINO bonus" });
    expect(result).toEqual({ status: "rejected" });
    expect(acknowledged).toContain(id);
    const receipt = await prisma.inboundReceipt.findFirstOrThrow({
      where: { providerEmailId: id },
      select: { status: true, lastErrorCode: true, messageId: true },
    });
    expect(receipt).toEqual({ status: "discarded", lastErrorCode: "REJECTED_BY_RULE", messageId: null });
    expect(await prisma.message.count({ where: { providerMessageId: id } })).toBe(0);
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: "mail.reject" },
      select: { reasonCode: true, safeMetadata: true },
    });
    expect(audit.reasonCode).toBe("REJECTED_BY_RULE");
    expect(audit.safeMetadata).toMatchObject({ ruleId: reject.id });
    // Another recipient kept by its own route keeps the mail.
    await updateRule(testContext(), reject.id, rule({ action: "REJECT", matchSubject: "casino", matchRecipient: "hello" }));
    const mixed = await deliver(ctx, f, [`hello@${f.domainName}`, `sales@${f.domainName}`], { subject: "casino" });
    expect(await items((mixed.result as { messageId: string }).messageId)).toEqual([
      { accountId: f.sales, folder: "INBOX", labels: [] },
    ]);
  });
});

describe("forwarding", () => {
  let f: Fixture;
  let forwardRule = "";
  beforeAll(async () => {
    f = await fixture("forward");
    forwardRule = (
      await createRule(
        testContext(),
        f.domainId,
        rule({ action: "FORWARD", matchRecipient: "hello", accountId: f.hello, forwardTo: "Me@Gmail.example" }),
      )
    ).id;
  });

  it("keeps the mail and stages one forward, sent like any mail: same content, clean files only, the chain header", async () => {
    const { result } = await deliver(ctx, f, [`hello@${f.domainName}`], {
      subject: "Plans",
      html: "<p>Hello <b>there</b>.</p>",
      attachments: [
        { filename: "plan.txt", contentType: "text/plain", bytes: new TextEncoder().encode("the plan") },
        { filename: "bad.txt", contentType: "text/plain", bytes: new TextEncoder().encode("EICAR test") },
      ],
    });
    const messageId = (result as { messageId: string }).messageId;
    expect(await items(messageId)).toEqual([{ accountId: f.hello, folder: "INBOX", labels: [] }]);
    const jobs = await prisma.job.findMany({
      where: { type: "mail.forward_message" },
      select: { payload: true, queue: true },
    });
    expect(jobs).toEqual([{ queue: "outbound", payload: { messageId, ruleId: forwardRule } }]);

    const forwarded = await forwardMessage(ctx, {
      messageId,
      ruleId: forwardRule,
    });
    expect(forwarded.status).toBe("queued");
    const again = await forwardMessage(ctx, {
      messageId,
      ruleId: forwardRule,
    });
    expect(again).toEqual(forwarded);

    const out = await prisma.message.findUniqueOrThrow({
      where: { id: (forwarded as { messageId: string }).messageId },
      include: { recipients: { orderBy: { type: "asc" } }, attachments: true, mailboxItems: true },
    });
    expect(out).toMatchObject({
      direction: "OUTBOUND",
      status: "READY",
      subject: "Plans",
      fromAddress: `hello@${f.domainName}`,
      fromName: "Anna Lindqvist via Bat Labs",
    });
    const original = await prisma.message.findUniqueOrThrow({ where: { id: messageId }, select: { textBody: true } });
    expect(out.textBody).toBe(original.textBody);
    expect(out.recipients.map((recipient) => [recipient.type, recipient.address])).toEqual([
      ["TO", "me@gmail.example"],
      ["REPLY_TO", "anna@lindqvist.example"],
    ]);
    expect(out.attachments.map((attachment) => attachment.filename)).toEqual(["plan.txt"]);
    expect(out.mailboxItems).toMatchObject([{ accountId: f.hello, folder: "SENT" }]);
    expect((out.headers as Record<string, string>)[FORWARD_HEADER]).toBe(forwardMark(getInstallId()));

    // What the provider is handed.
    let sent: FrozenOutboundMessage | null = null;
    const attempt = await prisma.deliveryAttempt.findFirstOrThrow({ where: { messageId: out.id } });
    await deliverAttempt(ctx, {
      deliveryAttemptId: attempt.id,
      sending: {
        provider: "resend",
        idempotencyWindowMs: 24 * 60 * 60 * 1000,
        async send(message) {
          sent = message;
          return { providerMessageId: `re-out-${crypto.randomUUID()}` };
        },
        async lookUp() {
          return null;
        },
      },
    });
    expect(sent).toMatchObject({
      from: `Anna Lindqvist via Bat Labs <hello@${f.domainName}>`,
      to: ["me@gmail.example"],
      replyTo: ["anna@lindqvist.example"],
      subject: "Plans",
      headers: { [FORWARD_HEADER]: forwardMark(getInstallId()) },
    });
    expect(sent!.html).toContain("<p>Hello <b>there</b>.</p>");
    expect(new TextDecoder().decode(sent!.attachments[0].bytes)).toBe("the plan");
  });

  it("the loop guard: mail this install forwarded comes back delivered but not forwarded again", async () => {
    const before = await prisma.job.count({ where: { type: "mail.forward_message" } });
    const { result } = await deliver(ctx, f, [`hello@${f.domainName}`], {
      headers: [[FORWARD_HEADER, forwardMark(getInstallId())]],
    });
    expect(result.status).toBe("imported");
    expect(await prisma.job.count({ where: { type: "mail.forward_message" } })).toBe(before);
    const skip = await prisma.auditEvent.findFirstOrThrow({
      where: { action: "mail.forward.skip", targetId: (result as { messageId: string }).messageId },
      select: { reasonCode: true },
    });
    expect(skip.reasonCode).toBe("LOOP");

    // Three other forwarders in a row: no fourth.
    const chain = ["a", "b", "c"].map((seed) => forwardMark(seed)).join(", ");
    const long = await deliver(ctx, f, [`hello@${f.domainName}`], { headers: [[FORWARD_HEADER, chain]] });
    const longSkip = await prisma.auditEvent.findFirstOrThrow({
      where: { action: "mail.forward.skip", targetId: (long.result as { messageId: string }).messageId },
      select: { reasonCode: true },
    });
    expect(longSkip.reasonCode).toBe("TOO_MANY_HOPS");

    // A shorter chain grows by this install's mark.
    const short = await deliver(ctx, f, [`hello@${f.domainName}`], { headers: [[FORWARD_HEADER, forwardMark("a")]] });
    const queued = await forwardMessage(ctx, {
      messageId: (short.result as { messageId: string }).messageId,
      ruleId: forwardRule,
    });
    const out = await prisma.message.findUniqueOrThrow({ where: { id: (queued as { messageId: string }).messageId } });
    expect((out.headers as Record<string, string>)[FORWARD_HEADER]).toBe(
      `${forwardMark("a")}, ${forwardMark(getInstallId())}`,
    );
  });

  it("a rule turned off, or an address that can't send, forwards nothing", async () => {
    const { result } = await deliver(ctx, f, [`hello@${f.domainName}`]);
    const messageId = (result as { messageId: string }).messageId;
    await updateRule(
      testContext(),
      forwardRule,
      rule({ enabled: false, action: "FORWARD", matchRecipient: "hello", accountId: f.hello, forwardTo: "me@gmail.example" }),
    );
    expect(
      await forwardMessage(ctx, { messageId, ruleId: forwardRule }),
    ).toEqual({ status: "skipped", reason: "RULE_CHANGED" });
    await updateRule(
      testContext(),
      forwardRule,
      rule({ action: "FORWARD", matchRecipient: "hello", accountId: f.hello, forwardTo: "me@gmail.example" }),
    );
    await prisma.domain.update({ where: { id: f.domainId }, data: { sendingEnabled: false } });
    expect(
      await forwardMessage(ctx, { messageId, ruleId: forwardRule }),
    ).toEqual({ status: "skipped", reason: "CANNOT_SEND" });
    await prisma.domain.update({ where: { id: f.domainId }, data: { sendingEnabled: true } });
  });
});

describe("the owner's routing settings", () => {
  let f: Fixture;
  let other: Fixture;
  beforeAll(async () => {
    f = await fixture("admin");
    other = await fixture("admin-other");
  });

  it("a name is an address or an alias, never both, whichever comes first", async () => {
    expect(await refused(addAlias(testContext(), f.hello, "sales"))).toBe("NAME_TAKEN");
    const alias = await addAlias(testContext(), f.hello, "team");
    expect(alias.emailAddress).toBe(`team@${f.domainName}`);
    expect(await refused(addAlias(testContext(), f.sales, "TEAM"))).toBe("NAME_TAKEN");
    await expect(
      createManagedAddress(testContext(), { localpart: "team", domain: f.domainName }),
    ).rejects.toBeInstanceOf(ManagedAddressNameIsAliasError);
    // The database holds the line too.
    await expect(
      prisma.account.create({ data: { domainId: f.domainId, emailAddress: `team@${f.domainName}` } }),
    ).rejects.toThrow(/Unique constraint/);
    await expect(
      prisma.addressAlias.create({
        data: { domainId: f.domainId, accountId: f.hello, emailAddress: `x@${other.domainName}` },
      }),
    ).rejects.toThrow(/its address's domain/);
    await removeAlias(testContext(), alias.id);
    expect(await prisma.addressAlias.count({ where: { id: alias.id } })).toBe(0);
  });

  it("settings stay on their domain", async () => {
    expect(await refused(setCatchAll(testContext(), f.domainId, other.hello))).toBe("ADDRESS_NOT_FOUND");
    expect(await refused(createRule(testContext(), f.domainId, rule({ accountId: other.hello })))).toBe(
      "ADDRESS_NOT_FOUND",
    );
    await expect(
      prisma.domain.update({ where: { id: f.domainId }, data: { catchAllAccountId: other.hello } }),
    ).rejects.toThrow();
  });

  it("refuses a forward to its own domains and a reject with no condition", async () => {
    expect(
      await refused(
        createRule(
          testContext(),
          f.domainId,
          rule({ action: "FORWARD", accountId: f.hello, forwardTo: `x@${f.domainName.toUpperCase()}` }),
        ),
      ),
    ).toBe("FORWARD_TO_OWN_DOMAIN");
    expect(await refused(createRule(testContext(), f.domainId, rule({ action: "REJECT" })))).toBe(
      "REJECT_NEEDS_CONDITION",
    );
    expect(
      await refused(
        createRule(testContext(), f.domainId, rule({ action: "REJECT", matchRecipient: "  " })),
      ),
    ).toBe("REJECT_NEEDS_CONDITION");
  });

  it("orders rules, and tries an address against them as the worker would", async () => {
    const a = await createRule(testContext(), f.domainId, rule({ matchRecipient: "ops-*", accountId: f.sales }));
    const b = await createRule(
      testContext(),
      f.domainId,
      rule({ matchRecipient: "ops-*", accountId: f.hello, label: "Ops" }),
    );
    expect(await tryRoute(ctx, f.domainId, { recipient: "ops-eu", from: null, subject: null })).toMatchObject({
      outcome: "deliver",
      accountId: f.sales,
      ruleId: a.id,
    });
    expect(await refused(reorderRules(testContext(), f.domainId, [b.id]))).toBe("RULES_CHANGED");
    await reorderRules(testContext(), f.domainId, [b.id, a.id]);
    expect(await tryRoute(ctx, f.domainId, { recipient: `ops-eu@${f.domainName}`, from: null, subject: null })).toMatchObject({
      accountId: f.hello,
      ruleId: b.id,
      label: "Ops",
    });
    const view = (await readRouting(ctx)).find((domain) => domain.id === f.domainId)!;
    expect(view.rules.map((entry) => entry.id)).toEqual([b.id, a.id]);
    expect(view.addresses.map((address) => address.emailAddress)).toEqual([
      `hello@${f.domainName}`,
      `sales@${f.domainName}`,
    ]);
  });

  it("deleting the domain deletes its routing", async () => {
    const d = await fixture("admin-delete");
    await addAlias(testContext(), d.hello, "team");
    await setCatchAll(testContext(), d.domainId, d.sales);
    await createRule(testContext(), d.domainId, rule({ matchRecipient: "x" }));
    const plan = await describeDomainLifecycle(testContext(), d.domainId);
    await deleteDomain(testContext(), d.domainId, { confirmName: d.domainName, cleanup: [], planHash: plan.planHash });
    expect(await prisma.addressAlias.count({ where: { domainId: d.domainId } })).toBe(0);
    expect(await prisma.routingRule.count({ where: { domainId: d.domainId } })).toBe(0);
    expect((await prisma.domain.findUniqueOrThrow({ where: { id: d.domainId } })).catchAllAccountId).toBeNull();
  });
});
