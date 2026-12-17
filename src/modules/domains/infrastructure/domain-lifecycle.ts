import { publish } from "@/platform/live-updates";
import crypto from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import type { DomainLifecycle } from "@/generated/prisma/enums";
import { prisma } from "@/platform/db/prisma";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import type { RequestContext } from "@/platform/context";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import {
  lockDomainName,
  lockDomainSwitch,
  tryLockDomainName,
} from "@/modules/domains/infrastructure/domain-lock";
import {
  providerWorkRunning,
  trackProviderWork,
} from "@/modules/domains/application/domain-provider-work";
import {
  DomainControlError,
  dnsProviderError,
  dnsProviderFor,
  dropSetupState,
  ensureNameFreeOfCleanup,
  findDomainView,
  isSwitching,
  isUniqueViolation,
  mergeSetupState,
  ownState,
  providerError,
  recordKey,
  cancelRestoreIn,
  releaseStaleRestores,
  restoreDomainProviders,
  setupProviderFor,
  verifyDomainControl,
  type DirectionChoice,
  type RetiredRecord,
} from "@/modules/domains/infrastructure/domain-control";
import { NAME_HOLDING } from "@/modules/domains/domain/lifecycle";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import {
  eraseComposerCopies,
  requestPurgeIfUnreferenced,
} from "@/modules/mailbox";
import { lockConnection } from "@/modules/providers";
import { fetchesMail, usesNoticeQueue } from "@/platform/email-providers/registry";
import type { ProviderName } from "@/platform/email-providers/capabilities";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import {
  isSpfValue,
  spfAdded,
  type DnsUndoStep,
  type ProtectedDnsRecord,
  type UndoableDnsChange,
} from "@/platform/email-providers/dns-provider";
import { startDomainCheck } from "@/modules/domains/infrastructure/verification-check";

/**
 * A domain's life: archive, delete, restore.
 *
 * Archiving and deleting both stop the domain inside batmail at once: no
 * new mail is accepted, nothing more is sent (sends not yet handed to a
 * provider are cancelled, never resumed), and its addresses free their
 * names. An archive keeps its mail as read-only history and can be
 * restored; deleting purges the content. Outside batmail nothing changes
 * unless the owner ticks it: what batmail set up at a provider is kept
 * (it may still receive mail there, and it may cost), and DNS records are
 * only listed, for the owner to remove by hand (automatic DNS cleanup comes
 * with ownership tracking).
 *
 * Cleanup at a provider is offered only while no other domain of the same
 * name is active, archiving or being restored, anywhere in the install,
 * and never for a setup a newer domain superseded; it runs under the
 * install-wide name lock, so adding or restoring the name waits for it.
 */

export const lifecycleTimings = { callMs: 30_000, settleMs: 30_000 };

/** A cleanup, provider calls included (each has its own timeout). */
const CLEANUP_TIMEOUT_MS = 2 * 60 * 1000;
/** Archiving or deleting inside batmail: one transaction. */
const STOP_TIMEOUT_MS = 2 * 60 * 1000;

class ProviderCallTimeout extends MailProviderError {
  constructor(public readonly pending: Promise<unknown>) {
    super("PROVIDER_TIMEOUT", true, "TEMPORARY");
  }
}

/** Gives up waiting after `ms`, but hands back the call still running. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ProviderCallTimeout(promise.catch(() => {}))), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** One provider call for the domain: timed out, and counted while it runs. */
function providerCall<T>(ctx: RequestContext, domainName: string, promise: Promise<T>) {
  return withTimeout(trackProviderWork(ctx, domainName, promise), lifecycleTimings.callMs);
}

// ------------------------------------------------------------- the plan

/** One thing outside batmail the owner may tick; every one starts unticked. */
export type CleanupOption = {
  id: string;
  /**
   * `provider_setup`: what batmail made at the provider for this domain
   * (its webhook, receiving rules, queue, relay). `provider_domain`: the
   * provider's own domain (Resend's domain, the SES identity, Cloudflare's
   * Email Sending domain), offered only when batmail created it.
   */
  kind: "provider_setup" | "provider_domain" | "dns_record";
  provider: ProviderName;
  connectionName: string;
  resource?: "domain" | "sending_domain";
  /**
   * `dns_record`: a record batmail created (deleted) or changed
   * (put back as it was), checked against the live zone just now.
   */
  dns?: {
    action: "delete" | "revert";
    type: string;
    name: string;
    content: string;
    priority: number | null;
    newContent?: string;
    newPriority?: number | null;
    /** SPF: the terms batmail added, which putting it back takes out. */
    removes?: string[];
  };
};

/**
 * A DNS record left to the owner, and why: batmail found it
 * already there (adopted), it was changed since batmail set it, batmail
 * has no record of writing it (unknown), or the DNS host couldn't be asked
 * (unchecked). `restoreTo` is its earlier value; `removes` the SPF terms
 * batmail added.
 */
export type ManualDnsRecord = RetiredRecord & {
  reason: "adopted" | "changed" | "unknown" | "unchecked";
  restoreTo?: string;
  removes?: string[];
};

export type DomainLifecyclePlan = {
  domainId: string;
  name: string;
  lifecycle: DomainLifecycle;
  /** What archiving stops, or deleting deletes, inside batmail. */
  inside: {
    addresses: string[];
    messageCount: number;
    draftCount: number;
    /** Sends not yet accepted by a provider (queued, sending, awaiting review): cancelled. */
    pendingSends: number;
    /** Mail accepted from a provider but not yet delivered. */
    openReceipts: number;
  };
  /** What stays at each provider unless ticked. */
  retained: Array<{ provider: ProviderName; connectionName: string; webhook: boolean; providerDomain: boolean }>;
  cleanup: CleanupOption[];
  /** Why no cleanup is offered: another domain of this name holds its providers. */
  cleanupBlocked: "DOMAIN_NAME_IN_USE" | null;
  /** DNS records that stay unless ticked above: for the owner to look at, with why. */
  dnsRecords: ManualDnsRecord[];
  /** What the owner saw; archiving or deleting against another plan is refused. */
  planHash: string;
};

export type LifecycleResult = {
  lifecycle: DomainLifecycle;
  /** Archiving waits for these before it is archived. */
  openReceipts: number;
  /** Cleanup the owner ticked: done, or why not yet ("Finish cleanup" retries). */
  cleanup: { pending: boolean; errorCode: string | null };
};

type SetupRow = {
  id: string;
  connectionId: string;
  provider: string;
  sendingEnabled: boolean;
  providerDomainId: string | null;
  webhookId: string | null;
  webhookSecretVaultItemId: string | null;
  providerState: Prisma.JsonValue;
  connection: { name: string };
};

const setupSelect = {
  id: true,
  connectionId: true,
  provider: true,
  sendingEnabled: true,
  providerDomainId: true,
  webhookId: true,
  webhookSecretVaultItemId: true,
  providerState: true,
  connection: { select: { name: true } },
} as const;

/** Setups in a stable order, so the plan and its fingerprint are. */
const setupOrder = [{ provider: "asc" as const }, { id: "asc" as const }];

function setupOptionId(setupId: string) {
  return `provider:${setupId}`;
}

function domainOptionId(setupId: string) {
  return `provider-domain:${setupId}`;
}

function dnsOptionId(changeId: string) {
  return `dns:${changeId}`;
}

const changeSelect = {
  id: true,
  action: true,
  zoneId: true,
  recordId: true,
  type: true,
  name: true,
  contentBefore: true,
  priorityBefore: true,
  contentSet: true,
  prioritySet: true,
} as const;

/** Changes batmail may undo, newest first; `requested`: those the owner ticked. */
async function undoableChanges(
  database: Pick<Prisma.TransactionClient, "dnsRecordChange">,
  ctx: RequestContext,
  domainId: string,
  requested: boolean,
): Promise<UndoableDnsChange[]> {
  const rows = await database.dnsRecordChange.findMany({
    where: {
      domainId,
      action: { in: ["CREATED", "MODIFIED"] },
      undoneAt: null,
      undoRequestedAt: requested ? { not: null } : null,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: changeSelect,
  });
  return rows.map((row) => ({ ...row, action: row.action as "CREATED" | "MODIFIED" }));
}

/** What every other domain in use asks for: never undone. */
async function protectedDnsRecords(
  database: Pick<Prisma.TransactionClient, "domainDnsRecord">,
  domainId: string,
): Promise<ProtectedDnsRecord[]> {
  const rows = await database.domainDnsRecord.findMany({
    where: { domainId: { not: domainId }, domain: { lifecycle: { in: NAME_HOLDING } } },
    select: { type: true, name: true, value: true, priority: true, domain: { select: { name: true } } },
  });
  return rows.map((row) => ({ ...row, priority: row.priority ?? null, domainName: row.domain.name }));
}

/** The DNS host the domain's records were written through, if it can still be reached. */
async function dnsHostFor(ctx: RequestContext, setups: SetupRow[], domainName: string) {
  return dnsProviderFor(ctx, setups, domainName);
}

/**
 * The DNS part of the plan: each record batmail created or
 * changed, checked live, is offered to delete or put back while it is
 * exactly as batmail left it and nothing in use needs it; the rest of
 * the records the providers asked for are listed for the owner, with why.
 */
async function dnsPlanFor(
  ctx: RequestContext,
  domain: { id: string; name: string },
  setups: SetupRow[],
  asked: RetiredRecord[],
  blocked: boolean,
) {
  const options: CleanupOption[] = [];
  const manual: ManualDnsRecord[] = [];
  const [changes, adopted, requested] = await Promise.all([
    undoableChanges(prisma, ctx, domain.id, false),
    prisma.dnsRecordChange.findMany({
      where: { domainId: domain.id, action: "ADOPTED" },
      select: { type: true, name: true },
    }),
    prisma.dnsRecordChange.findMany({
      where: { domainId: domain.id, undoRequestedAt: { not: null }, undoneAt: null },
      select: { type: true, name: true },
    }),
  ]);
  const covered = new Set<string>();
  const cover = (type: string, name: string) => covered.add(`${type} ${name.toLowerCase()}`);
  for (const row of requested) cover(row.type, row.name);
  let steps: DnsUndoStep[] = [];
  if (!blocked && changes.length > 0) {
    try {
      const host = await dnsHostFor(ctx, setups, domain.name);
      steps = (await host.planUndo(domain.name, changes, await protectedDnsRecords(prisma, domain.id))).steps;
    } catch {
      steps = changes.map((change) => ({
        id: change.id,
        action: "UNREACHABLE" as const,
        type: change.type,
        name: change.name,
        content: change.contentSet,
        priority: change.prioritySet,
      }));
    }
  }
  const byId = new Map(changes.map((change) => [change.id, change]));
  for (const step of steps) {
    const change = byId.get(step.id)!;
    cover(step.type, step.name);
    const record = { type: step.type, name: step.name, value: step.content, priority: step.priority };
    if (step.action === "DELETE" || step.action === "REVERT") {
      options.push({
        id: dnsOptionId(step.id),
        kind: "dns_record",
        provider: "cloudflare",
        connectionName: "Cloudflare DNS",
        dns: {
          action: step.action === "DELETE" ? "delete" : "revert",
          type: step.type,
          name: step.name,
          content: step.content,
          priority: step.priority,
          ...(step.action === "REVERT" ? { newContent: step.newContent, newPriority: step.newPriority ?? null } : {}),
          ...(step.removes ? { removes: step.removes } : {}),
        },
      });
    } else if (step.action === "CHANGED" || step.action === "UNREACHABLE") {
      const spf = step.type === "TXT" && isSpfValue(change.contentSet) && change.contentBefore;
      manual.push({
        ...record,
        reason: step.action === "CHANGED" ? "changed" : "unchecked",
        ...(change.action === "MODIFIED" && !spf ? { restoreTo: change.contentBefore! } : {}),
        ...(spf ? { removes: spfAdded(change.contentBefore!, change.contentSet) } : {}),
      });
    }
    // GONE: nothing to do. NEEDED: another domain in use needs it; it stays.
  }
  for (const row of adopted) cover(row.type, row.name);
  const adoptedKeys = new Set(adopted.map((row) => `${row.type} ${row.name.toLowerCase()}`));
  for (const record of asked) {
    const key = `${record.type} ${record.name.toLowerCase()}`;
    if (covered.has(key) && !adoptedKeys.has(key)) continue;
    manual.push({ ...record, reason: adoptedKeys.has(key) ? "adopted" : "unknown" });
  }
  return { options, manual };
}

/** Sends not yet accepted by a provider: archiving or deleting cancels them. */
const UNSENT = ["QUEUED", "SENDING", "UNKNOWN_REQUIRES_REVIEW"] as const;

/** Receipts still to be delivered. */
const OPEN_RECEIPT = { notIn: ["completed", "discarded"] };

/** Another domain of this name holds the providers now. */
async function nameHeldElsewhere(
  database: Pick<Prisma.TransactionClient, "domain">,
  name: string,
  domainId: string,
) {
  const held = await database.domain.count({
    where: { name, id: { not: domainId }, lifecycle: { in: NAME_HOLDING } },
  });
  return held > 0;
}

/** A record's name read against its own domain. */
function fullName(name: string, domainName: string) {
  const value = name.trim().replace(/\.$/, "").toLowerCase();
  if (!value || value === "@") return domainName;
  return value === domainName || value.endsWith(`.${domainName}`) ? value : `${value}.${domainName}`;
}

/**
 * The records this domain's providers asked for, as full names, less those
 * another domain in use asks for too (they are its, as much as this one's).
 */
async function dnsRecordsFor(ctx: RequestContext, domainId: string, name: string, setups: SetupRow[]) {
  const [rows, others] = await Promise.all([
    prisma.domainDnsRecord.findMany({
      where: { domainId },
      orderBy: [{ name: "asc" }, { type: "asc" }, { value: "asc" }],
      select: { type: true, name: true, value: true, priority: true },
    }),
    prisma.domainDnsRecord.findMany({
      where: {
        domainId: { not: domainId },
        domain: { lifecycle: { in: NAME_HOLDING }, OR: [{  }, { name }] },
      },
      select: { type: true, name: true, value: true, priority: true, domain: { select: { name: true } } },
    }),
  ]);
  const retired = setups.flatMap((setup) => ownState(setup.providerState).retiredRecords ?? []);
  const needed = new Set(
    others.map((record) => recordKey({ ...record, name: fullName(record.name, record.domain.name) })),
  );
  const seen = new Map<string, RetiredRecord>();
  for (const record of [...rows, ...retired]) {
    const asked = { type: record.type, name: fullName(record.name, name), value: record.value, priority: record.priority ?? null };
    const key = recordKey(asked);
    if (!needed.has(key)) seen.set(key, asked);
  }
  return [...seen.values()];
}

function resourceOf(setup: SetupRow): CleanupOption["resource"] {
  return setup.provider === "cloudflare" ? "sending_domain" : "domain";
}

/** What may be cleaned up at each provider: only what batmail made, never a superseded setup's. */
async function cleanupOptionsFor(ctx: RequestContext, setups: SetupRow[]) {
  const options: CleanupOption[] = [];
  for (const setup of setups) {
    const own = ownState(setup.providerState);
    if (own.superseded || own.removing) continue;
    if (!setup.providerDomainId && !setup.webhookId) continue;
    const base = {
      provider: setup.provider as ProviderName,
      connectionName: setup.connection.name,
    };
    options.push({ id: setupOptionId(setup.id), kind: "provider_setup", ...base });
    // The provider's own domain only when batmail created it; Cloudflare's
    // domain is the zone, so only its Email Sending domain, where it sends.
    if (!own.createdHere || !setup.providerDomainId) continue;
    if (setup.provider === "cloudflare" && !setup.sendingEnabled) continue;
    const provider = await setupProviderFor(ctx, setup.connectionId).catch(() => null);
    if (!provider?.deleteProviderDomain) continue;
    options.push({ id: domainOptionId(setup.id), kind: "provider_domain", resource: resourceOf(setup), ...base });
  }
  return options;
}

function planHashOf(plan: Pick<DomainLifecyclePlan, "cleanup" | "cleanupBlocked" | "dnsRecords">) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([plan.cleanup, plan.cleanupBlocked, plan.dnsRecords]))
    .digest("hex");
}

async function loadDomain(ctx: RequestContext, domainId: string, states: DomainLifecycle[]) {
  const domain = await prisma.domain.findFirst({
    where: { id: domainId, lifecycle: { in: states } },
    select: { id: true, name: true, lifecycle: true, providerSetups: { select: setupSelect, orderBy: setupOrder } },
  });
  if (!domain) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
  return domain;
}

/**
 * What archiving or deleting the domain does: what stops or goes
 * inside batmail, what stays outside, and what the owner may tick to be
 * cleaned up there.
 */
export async function describeDomainLifecycle(
  ctx: RequestContext,
  domainId: string,
): Promise<DomainLifecyclePlan> {
  const domain = await loadDomain(ctx, domainId, ["ACTIVE", "ARCHIVING", "ARCHIVED"]);
  return planFor(ctx, domain);
}

async function planFor(
  ctx: RequestContext,
  domain: { id: string; name: string; lifecycle: DomainLifecycle; providerSetups: SetupRow[] },
): Promise<DomainLifecyclePlan> {
  const domainId = domain.id;
  const setups = domain.providerSetups;
  const [addresses, messageCount, draftCount, pendingSends, openReceipts, blocked, dnsRecords] = await Promise.all([
    prisma.account.findMany({
      where: { domainId, deletedAt: null },
      orderBy: { emailAddress: "asc" },
      select: { emailAddress: true },
    }),
    prisma.mailboxItem.count({ where: { purgedAt: null, account: { domainId, deletedAt: null } } }),
    prisma.draft.count({ where: { status: "ACTIVE", account: { domainId, deletedAt: null } } }),
    prisma.deliveryAttempt.count({
      where: { status: { in: [...UNSENT] }, message: { sendingAccount: { domainId } } },
    }),
    prisma.inboundReceipt.count({ where: { domainId, status: OPEN_RECEIPT } }),
    nameHeldElsewhere(prisma, domain.name, domainId),
    dnsRecordsFor(ctx, domainId, domain.name, setups),
  ]);
  const dns = await dnsPlanFor(ctx, domain, setups, dnsRecords, blocked);
  const cleanup = blocked ? [] : [...(await cleanupOptionsFor(ctx, setups)), ...dns.options];
  const plan = {
    cleanup,
    cleanupBlocked: blocked ? ("DOMAIN_NAME_IN_USE" as const) : null,
    dnsRecords: dns.manual,
  };
  return {
    domainId,
    name: domain.name,
    lifecycle: domain.lifecycle,
    inside: {
      addresses: addresses.map((item) => item.emailAddress),
      messageCount,
      draftCount,
      pendingSends,
      openReceipts,
    },
    retained: setups.map((setup) => ({
      provider: setup.provider as ProviderName,
      connectionName: setup.connection.name,
      webhook: Boolean(setup.webhookId),
      providerDomain: Boolean(setup.providerDomainId),
    })),
    ...plan,
    planHash: planHashOf(plan),
  };
}

/** The owner's ticks, checked against what was offered. */
function chosenCleanup(plan: DomainLifecyclePlan, input: { cleanup?: string[]; planHash: string }) {
  if (input.planHash !== plan.planHash) {
    throw new DomainControlError("DOMAIN_LIFECYCLE_PLAN_CHANGED", 409);
  }
  const offered = new Set(plan.cleanup.map((option) => option.id));
  const chosen = new Set(input.cleanup ?? []);
  for (const id of chosen) {
    if (!offered.has(id)) throw new DomainControlError("DOMAIN_LIFECYCLE_PLAN_CHANGED", 409);
  }
  return chosen;
}

// -------------------------------------------------- stopping inside

/**
 * Cancels every send of the domain's addresses a provider hasn't accepted:
 * queued, sending, or awaiting review after an unclear outcome. The attempt
 * and its history stay; the reason says what it was. A send
 * whose provider call is in flight may still record its real outcome.
 */
async function cancelUnsentAttempts(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  domainId: string,
  reason: "DOMAIN_ARCHIVED" | "DOMAIN_DELETED",
  now: Date,
) {
  const scope = { message: { sendingAccount: { domainId } } };
  const queued = await transaction.deliveryAttempt.updateMany({
    where: { ...scope, status: "QUEUED" },
    data: { status: "CANCELLED", lastErrorCode: reason, completedAt: now },
  });
  const sending = await transaction.deliveryAttempt.updateMany({
    where: { ...scope, status: "SENDING" },
    data: { status: "CANCELLED", lastErrorCode: `${reason}_OUTCOME_UNKNOWN`, completedAt: now },
  });
  const review = await transaction.deliveryAttempt.updateMany({
    where: { ...scope, status: "UNKNOWN_REQUIRES_REVIEW" },
    data: { status: "CANCELLED", lastErrorCode: `${reason}_REVIEW`, completedAt: now },
  });
  return queued.count + sending.count + review.count;
}

/** Mail accepted but not delivered is never delivered; anything staged for it is purged. */
async function discardOpenReceipts(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  domainId: string,
  reason: string,
  now: Date,
) {
  const receipts = await transaction.inboundReceipt.findMany({
    where: { domainId, status: OPEN_RECEIPT },
    select: { id: true, messageId: true },
  });
  if (receipts.length === 0) return 0;
  await transaction.inboundReceipt.updateMany({
    where: { id: { in: receipts.map((receipt) => receipt.id) } },
    data: { status: "discarded", leaseExpiresAt: null, lastErrorCode: reason },
  });
  const staged = await transaction.message.findMany({
    where: {
      status: "STAGING",
      id: { in: receipts.flatMap((receipt) => (receipt.messageId ? [receipt.messageId] : [])) },
    },
    select: { id: true },
  });
  for (const message of staged) {
    await requestPurgeIfUnreferenced(transaction, ctx, { messageId: message.id, now, force: true });
  }
  return receipts.length;
}

/**
 * Locks what archiving or deleting must not cross: the domain (notices
 * being accepted, mail being delivered and sends starting hold it shared)
 * and each connection it uses (sends being reserved hold it).
 */
async function lockForStop(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  domainId: string,
  states: DomainLifecycle[],
) {
  await lockDomainSwitch(transaction, ctx, domainId);
  const domain = await transaction.domain.findFirst({
    where: { id: domainId, lifecycle: { in: states } },
    select: {
      id: true,
      name: true,
      lifecycle: true,
      archivedAt: true,
      receivingConnectionId: true,
      sendingConnectionId: true,
      providerSetups: { select: setupSelect, orderBy: setupOrder },
    },
  });
  if (!domain) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
  const connections = [
    ...new Set(
      [
        domain.receivingConnectionId,
        domain.sendingConnectionId,
        ...domain.providerSetups.map((setup) => setup.connectionId),
      ].filter((id): id is string => Boolean(id)),
    ),
  ].sort();
  for (const connectionId of connections) await lockConnection(transaction, connectionId);
  return domain;
}

/** Marks the setups the owner ticked for cleanup at their providers. */
async function markCleanup(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  domainId: string,
  setups: SetupRow[],
  chosen: Set<string>,
) {
  let marked = 0;
  for (const setup of setups) {
    if (!chosen.has(setupOptionId(setup.id)) && !chosen.has(domainOptionId(setup.id))) continue;
    await mergeSetupState(transaction, ctx, setup.id, {
      removing: true,
      ...(chosen.has(domainOptionId(setup.id)) ? { deleteProviderDomain: true } : {}),
    });
    marked += 1;
  }
  const dnsIds = [...chosen].filter((id) => id.startsWith("dns:")).map((id) => id.slice(4));
  if (dnsIds.length > 0) {
    const requested = await transaction.dnsRecordChange.updateMany({
      where: { domainId, id: { in: dnsIds }, undoneAt: null },
      data: { undoRequestedAt: new Date() },
    });
    marked += requested.count;
  }
  return marked;
}

// ------------------------------------------------------------ archive

/**
 * Where a domain already is, for a request repeated after it took effect
 * (a double submit, a retry after a lost answer): answered with the current
 * state, changing nothing.
 */
async function alreadyThere(
  ctx: RequestContext,
  domainId: string,
  states: DomainLifecycle[],
): Promise<LifecycleResult | null> {
  const domain = await prisma.domain.findFirst({
    where: { id: domainId, lifecycle: { in: states } },
    select: { lifecycle: true },
  });
  if (!domain) return null;
  const openReceipts =
    domain.lifecycle === "ARCHIVING"
      ? await prisma.inboundReceipt.count({ where: { domainId, status: OPEN_RECEIPT } })
      : 0;
  return {
    lifecycle: domain.lifecycle,
    openReceipts,
    cleanup: { pending: await cleanupPending(ctx, domainId), errorCode: null },
  };
}

/**
 * Archives an active domain: it stops at once (no new mail, sends
 * not yet accepted cancelled), and once the mail it already accepted is
 * delivered it is archived: read-only history, its names free. With
 * nothing accepted and waiting, that is now.
 */
export async function archiveDomain(
  ctx: RequestContext,
  domainId: string,
  input: { cleanup?: string[]; planHash: string },
): Promise<LifecycleResult> {
  const repeated = await alreadyThere(ctx, domainId, ["ARCHIVING", "ARCHIVED"]);
  if (repeated) return repeated;
  const current = await loadDomain(ctx, domainId, ["ACTIVE"]);
  const plan = await planFor(ctx, current);
  const chosen = chosenCleanup(plan, input);
  const outcome = await prisma.$transaction(
    async (transaction) => {
      const domain = await lockForStop(transaction, ctx, domainId, ["ACTIVE"]);
      if (domain.providerSetups.some((setup) => isSwitching(setup.providerState))) {
        throw new DomainControlError("DOMAIN_SWITCH_UNFINISHED", 409);
      }
      const now = new Date();
      const cancelled = await cancelUnsentAttempts(transaction, ctx, domainId, "DOMAIN_ARCHIVED", now);
      await transaction.domain.update({
        where: { id: domainId },
        data: { lifecycle: "ARCHIVING", sendingEnabled: false, receivingEnabled: false },
      });
      const marked = await markCleanup(transaction, ctx, domainId, domain.providerSetups, chosen);
      const openReceipts = await transaction.inboundReceipt.count({
        where: { domainId, status: OPEN_RECEIPT },
      });
      await appendAuditEvent(transaction, ctx, {
        action: "domain.archive",
        targetType: "domain",
        targetId: domainId,
        safeMetadata: { domainId, affectedCount: cancelled, requestedCount: marked, pendingCount: openReceipts },
        recovery: { reversible: true },
      });
      // Its warnings go with it.
      await publish("health", transaction);
      if (openReceipts === 0) await settleArchive(transaction, ctx, domainId, now);
      return { openReceipts };
    },
    { maxWait: 10_000, timeout: STOP_TIMEOUT_MS },
  );
  if (outcome.openReceipts > 0) {
    return { lifecycle: "ARCHIVING", openReceipts: outcome.openReceipts, cleanup: { pending: chosen.size > 0, errorCode: null } };
  }
  return { lifecycle: "ARCHIVED", openReceipts: 0, cleanup: await cleanupAfter(ctx, domainId) };
}

/**
 * Archived: its addresses are archived (read-only, names free) and its
 * setups kept, for restoring, with no connection in use.
 */
async function settleArchive(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  domainId: string,
  now: Date,
) {
  await transaction.domain.update({
    where: { id: domainId },
    data: {
      lifecycle: "ARCHIVED",
      archivedAt: now,
      restoreStartedAt: null,
      receivingConnectionId: null,
      sendingConnectionId: null,
      receivingEnabled: false,
      sendingEnabled: false,
      verified: false,
    },
  });
  await transaction.account.updateMany({
    where: { domainId, deletedAt: null },
    data: { archivedAt: now, isActive: false },
  });
  await transaction.domainProviderSetup.updateMany({
    where: { domainId, archivedAt: null },
    data: { archivedAt: now },
  });
  await appendAuditEvent(transaction, ctx, {
    action: "domain.archive.settle",
    targetType: "domain",
    targetId: domainId,
    safeMetadata: { domainId },
    recovery: { reversible: true },
  });
}

/**
 * Finishes an archive waiting on mail it accepted: archived once
 * that mail is delivered; or, with `discardReceipts` (the owner saw how
 * many), what is still waiting is discarded and it is archived now.
 */
export async function finishArchive(
  ctx: RequestContext,
  domainId: string,
  input: { discardReceipts?: boolean },
): Promise<LifecycleResult> {
  const repeated = await alreadyThere(ctx, domainId, ["ARCHIVED"]);
  if (repeated) return repeated;
  const outcome = await prisma.$transaction(
    async (transaction) => {
      await lockForStop(transaction, ctx, domainId, ["ARCHIVING"]);
      const now = new Date();
      if (input.discardReceipts) {
        const discarded = await discardOpenReceipts(transaction, ctx, domainId, "DISCARDED_BY_OWNER", now);
        await appendAuditEvent(transaction, ctx, {
          action: "domain.archive.discard_receipts",
          targetType: "domain",
          targetId: domainId,
          safeMetadata: { domainId, affectedCount: discarded },
          recovery: { reversible: false },
        });
      }
      const openReceipts = await transaction.inboundReceipt.count({
        where: { domainId, status: OPEN_RECEIPT },
      });
      if (openReceipts === 0) await settleArchive(transaction, ctx, domainId, now);
      return { openReceipts };
    },
    { maxWait: 10_000, timeout: STOP_TIMEOUT_MS },
  );
  if (outcome.openReceipts > 0) {
    const pending = await cleanupPending(ctx, domainId);
    return { lifecycle: "ARCHIVING", openReceipts: outcome.openReceipts, cleanup: { pending, errorCode: null } };
  }
  return { lifecycle: "ARCHIVED", openReceipts: 0, cleanup: await cleanupAfter(ctx, domainId) };
}

// ------------------------------------------------------------- delete

/**
 * Deletes a domain for good: it stops like an archive; mail it
 * accepted is discarded; every copy its addresses hold is purged, with each
 * message's content and files once no other address (active, archived or
 * retired) holds it; drafts and uploads go; the addresses are deleted,
 * keeping their names in the history rows. Works on an active domain or an
 * archive. The owner typed the name.
 */
export async function deleteDomain(
  ctx: RequestContext,
  domainId: string,
  input: { confirmName: string; cleanup?: string[]; planHash: string },
): Promise<LifecycleResult> {
  const repeated = await alreadyThere(ctx, domainId, ["DELETED"]);
  if (repeated) return repeated;
  const current = await prisma.domain.findFirst({
    where: { id: domainId },
    select: { lifecycle: true },
  });
  if (!current) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
  // A restore is cancelled (or finished) first.
  if (current.lifecycle === "RESTORING") throw new DomainControlError("DOMAIN_RESTORE_UNFINISHED", 409);
  const loaded = await loadDomain(ctx, domainId, ["ACTIVE", "ARCHIVING", "ARCHIVED"]);
  if (input.confirmName.trim().toLowerCase() !== loaded.name) {
    throw new DomainControlError("DOMAIN_DELETE_CONFIRMATION", 422);
  }
  const plan = await planFor(ctx, loaded);
  const chosen = chosenCleanup(plan, input);
  await prisma.$transaction(
    async (transaction) => {
      const domain = await lockForStop(transaction, ctx, domainId, ["ACTIVE", "ARCHIVING", "ARCHIVED"]);
      if (domain.lifecycle === "ACTIVE" && domain.providerSetups.some((setup) => isSwitching(setup.providerState))) {
        throw new DomainControlError("DOMAIN_SWITCH_UNFINISHED", 409);
      }
      const now = new Date();
      const cancelled = await cancelUnsentAttempts(transaction, ctx, domainId, "DOMAIN_DELETED", now);
      await discardOpenReceipts(transaction, ctx, domainId, "DOMAIN_DELETED", now);
      await transaction.domain.update({
        where: { id: domainId },
        data: {
          lifecycle: "DELETED",
          deletedAt: now,
          restoreStartedAt: null,
          receivingConnectionId: null,
          sendingConnectionId: null,
          receivingEnabled: false,
          sendingEnabled: false,
          verified: false,
        },
      });
      await markCleanup(transaction, ctx, domainId, domain.providerSetups, chosen);
      // Setups not ticked are forgotten here (their DNS rows go with them),
      // while what they made at the provider stays there.
      for (const setup of domain.providerSetups) {
        if (chosen.has(setupOptionId(setup.id)) || chosen.has(domainOptionId(setup.id))) {
          await transaction.domainProviderSetup.update({
            where: { id: setup.id },
            data: { archivedAt: now },
          });
          continue;
        }
        await forgetSetup(transaction, ctx, domainId, setup);
      }
      const deleted = await deleteDomainMail(transaction, ctx, domainId, now);
      await appendAuditEvent(transaction, ctx, {
        action: "domain.delete",
        targetType: "domain",
        targetId: domainId,
        safeMetadata: {
          domainId,
          mailboxCount: deleted.addressCount,
          messageCount: deleted.copyCount,
          draftCount: deleted.draftCount,
          affectedCount: cancelled,
          requestedCount: chosen.size,
        },
        recovery: { reversible: false },
      });
    },
    { maxWait: 10_000, timeout: STOP_TIMEOUT_MS },
  );
  return { lifecycle: "DELETED", openReceipts: 0, cleanup: await cleanupAfter(ctx, domainId) };
}

/** Forgets a setup inside batmail: its row (DNS rows cascade) and its webhook secret. */
async function forgetSetup(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  domainId: string,
  setup: Pick<SetupRow, "id" | "webhookSecretVaultItemId">,
) {
  await transaction.domainProviderSetup.deleteMany({ where: { id: setup.id, domainId } });
  if (setup.webhookSecretVaultItemId) {
    await transaction.vaultItem.deleteMany({ where: { id: setup.webhookSecretVaultItemId } });
  }
}

/**
 * Deletes everything of the domain's inside batmail, in the delete's
 * transaction, under the domain's lock:
 * - every copy its addresses hold is purged (a tombstone stays), and each
 *   message whose last copy that was is purged: its files and content go.
 *   A message any other address still holds, active,
 *   archived or retired, keeps them;
 * - their drafts lose their content, and composer uploads are deleted by
 *   the worker;
 * - the addresses are deleted: a tombstone row keeps the name for the
 *   history that points at it. Names are unique only among addresses in
 *   use, so the name can be used again (no `.invalid` renaming).
 */
async function deleteDomainMail(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  domainId: string,
  now: Date,
) {
  const addresses = await transaction.account.findMany({
    where: { domainId, deletedAt: null },
    select: { id: true },
  });
  const accountIds = addresses.map((address) => address.id);
  let copyCount = 0;
  let draftCount = 0;
  if (accountIds.length === 0) return { addressCount: 0, copyCount, draftCount };
  const copies = await transaction.mailboxItem.findMany({
    where: { accountId: { in: accountIds }, purgedAt: null },
    select: { messageId: true },
  });
  copyCount = copies.length;
  // Moved to Trash the way deleting does, then purged at once (a purged
  // copy is always in Trash).
  await transaction.$executeRaw`
    UPDATE public.mailbox_items
    SET previous_folder = CASE WHEN folder = 'TRASH' THEN previous_folder ELSE folder END,
        folder = 'TRASH',
        trashed_at = COALESCE(trashed_at, ${now}),
        purge_eligible_at = COALESCE(purge_eligible_at, ${now}),
        purged_at = ${now},
        labels = '{}',
        updated_at = ${now}
    WHERE purged_at IS NULL
      AND account_id IN (
        SELECT id FROM public.accounts
        WHERE domain_id = ${domainId}::uuid AND deleted_at IS NULL
      )
  `;
  for (const messageId of [...new Set(copies.map((copy) => copy.messageId))].sort()) {
    await requestPurgeIfUnreferenced(transaction, ctx, { messageId, now });
  }

  const drafts = await transaction.draft.findMany({
    where: { accountId: { in: accountIds } },
    select: { id: true, status: true },
  });
  draftCount = drafts.filter((draft) => draft.status === "ACTIVE").length;
  if (drafts.length > 0) {
    const draftIds = drafts.map((draft) => draft.id);
    // Files still in the composer go; a sent one belongs to its message
    // (same stored file), purged with it.
    const uploads = await transaction.draftAttachment.findMany({
      where: { draftId: { in: draftIds }, state: { in: ["CHECKING", "READY", "REJECTED"] } },
      select: { id: true },
    });
    await transaction.draftAttachment.updateMany({
      where: { id: { in: uploads.map((upload) => upload.id) } },
      data: { state: "DETACHED" },
    });
    for (const upload of uploads) {
      await enqueueJob(transaction, ctx, {
        queue: "maintenance",
        type: "mail.delete_draft_attachment_object",
        payload: { attachmentId: upload.id },
        idempotencyKey: `delete-draft-attachment:${upload.id}`,
        maxAttempts: 20,
      });
    }
    // Every draft loses its words, recipients and file names; unsent ones
    // are discarded, sent ones keep their status for history.
    await eraseComposerCopies(transaction, ctx, draftIds);
    await transaction.draft.updateMany({
      where: { id: { in: draftIds }, status: "ACTIVE" },
      data: { status: "DISCARDED" },
    });
  }

  await transaction.account.updateMany({
    where: { domainId, deletedAt: null },
    data: { isActive: false, deletedAt: now, displayName: null, signatureHtml: null },
  });
  // The people its mail came from and went to go with it.
  await transaction.contact.deleteMany({ where: { accountId: { in: accountIds } } });
  // What the owner taught the spam filter about senders, per address.
  await transaction.senderReputation.deleteMany({ where: { accountId: { in: accountIds } } });
  // Its last SPF/DKIM/DMARC check. The suppression list is the
  // install's, not the domain's: it stays.
  await transaction.domainAuthCheck.deleteMany({ where: { domainId } });
  // And its routing: aliases, rules and the catch-all.
  await transaction.domain.updateMany({
    where: { id: domainId },
    data: { catchAllAccountId: null },
  });
  await transaction.addressAlias.deleteMany({ where: { domainId } });
  await transaction.routingRule.deleteMany({ where: { domainId } });
  await transaction.$executeRaw`
    UPDATE public.accounts
    SET retired_at = COALESCE(retired_at, ${now})
    WHERE domain_id = ${domainId}::uuid AND deleted_at = ${now}
  `;
  for (const address of addresses) {
    await appendAuditEvent(transaction, ctx, {
      action: "managed_address.delete",
      targetType: "managed_address",
      targetId: address.id,
      safeMetadata: { domainId },
      recovery: { reversible: false },
    });
  }
  return { addressCount: addresses.length, copyCount, draftCount };
}

// ------------------------------------------------------------ restore

export type RestoreResult = {
  lifecycle: DomainLifecycle;
  /** Why the restore isn't finished yet: verify again, or cancel. */
  errorCode: string | null;
};

/**
 * Restores an archive: its names are taken back (refused if a
 * domain or address in use has one now), then its providers are set up
 * (reusing what it had, making what is missing, or other providers through
 * the same setup as adding), and once what it needs is verified it is
 * active again. Mail the providers received while it was archived is never
 * collected. A restore that stops halfway stays "being restored": verify
 * again or cancel it; after a day it gives its names back.
 */
export async function restoreDomain(
  ctx: RequestContext,
  domainId: string,
  input: { receiving: DirectionChoice; sending: DirectionChoice },
): Promise<RestoreResult> {
  if (!input.receiving && !input.sending) throw new DomainControlError("DOMAIN_DIRECTION_REQUIRED", 422);
  const current = await prisma.domain.findFirst({
    where: { id: domainId, lifecycle: { in: ["ARCHIVED", "RESTORING"] } },
    select: { name: true, lifecycle: true },
  });
  if (!current) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
  if (current.lifecycle === "ARCHIVED") await startRestore(ctx, domainId, current.name);
  try {
    await restoreDomainProviders(ctx, domainId, input);
  } catch (error) {
    return { lifecycle: "RESTORING", errorCode: providerError(error).code };
  }
  return verifyRestore(ctx, domainId);
}

async function startRestore(ctx: RequestContext, domainId: string, name: string) {
  try {
    await prisma.$transaction(
      async (transaction) => {
        if (!(await tryLockDomainName(transaction, name))) {
          throw new DomainControlError("DOMAIN_CLEANUP_UNFINISHED", 409);
        }
        await ensureNameFreeOfCleanup(transaction, name);
        await releaseStaleRestores(ctx, transaction, name);
        await lockDomainSwitch(transaction, ctx, domainId);
        const domain = await transaction.domain.findFirst({
          where: { id: domainId, lifecycle: "ARCHIVED" },
          select: { id: true },
        });
        if (!domain) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
        const now = new Date();
        // Checked first, so the owner hears which: the name, or an address.
        if (await nameHeldElsewhere(transaction, name, domainId)) {
          throw new DomainControlError("DOMAIN_NAME_IN_USE", 409);
        }
        await transaction.domain.update({
          where: { id: domainId },
          data: {
            lifecycle: "RESTORING",
            restoreStartedAt: now,
            // Mail its providers received before now (while archived) is
            // never collected for it.
            receivingSince: now,
          },
        });
        const addresses = await transaction.account.findMany({
          where: { domainId, deletedAt: null },
          select: { emailAddress: true },
        });
        const taken = await transaction.account.findMany({
          where: {
            emailAddress: { in: addresses.map((address) => address.emailAddress) },
            domainId: { not: domainId },
            deletedAt: null,
            archivedAt: null,
          },
          select: { emailAddress: true },
          orderBy: { emailAddress: "asc" },
        });
        if (taken.length > 0) {
          throw new DomainControlError(
            "DOMAIN_ADDRESS_IN_USE",
            409,
            taken.map((address) => address.emailAddress),
          );
        }
        await transaction.account.updateMany({
          where: { domainId, deletedAt: null },
          data: { archivedAt: null },
        });
        await appendAuditEvent(transaction, ctx, {
          action: "domain.restore.start",
          targetType: "domain",
          targetId: domainId,
          safeMetadata: { domainId, mailboxCount: addresses.length },
          recovery: { reversible: true },
        });
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  } catch (error) {
    if (isUniqueViolation(error)) throw new DomainControlError("DOMAIN_NAME_IN_USE", 409);
    throw error;
  }
}

/**
 * Checks a domain being restored at its providers, and makes it active once
 * every direction it chose is verified and receiving has its webhook (or
 * queue, or is fetched). Otherwise it stays being restored, with the reason.
 */
export async function verifyRestore(ctx: RequestContext, domainId: string): Promise<RestoreResult> {
  try {
    await verifyDomainControl(ctx, domainId);
  } catch (error) {
    return { lifecycle: "RESTORING", errorCode: providerError(error).code };
  }
  const domain = await prisma.domain.findFirst({
    where: { id: domainId, lifecycle: "RESTORING" },
    select: {
      verified: true,
      receivingConnectionId: true,
      sendingConnectionId: true,
      receivingEnabled: true,
      sendingEnabled: true,
      providerSetups: {
        where: { archivedAt: null },
        select: { connectionId: true, provider: true, webhookId: true, webhookSecretVaultItemId: true },
      },
    },
  });
  if (!domain) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
  const receiver = domain.providerSetups.find((setup) => setup.connectionId === domain.receivingConnectionId);
  const notice =
    receiver &&
    (usesNoticeQueue(receiver.provider) ||
      fetchesMail(receiver.provider) ||
      (receiver.webhookId && receiver.webhookSecretVaultItemId));
  const ready =
    domain.verified &&
    (!domain.receivingConnectionId || (domain.receivingEnabled && Boolean(notice))) &&
    (!domain.sendingConnectionId || domain.sendingEnabled);
  if (!ready) {
    return {
      lifecycle: "RESTORING",
      errorCode: domain.verified && domain.receivingConnectionId && !notice ? "DOMAIN_WEBHOOK_NOT_CONFIGURED" : "DOMAIN_NOT_VERIFIED",
    };
  }
  await prisma.$transaction(async (transaction) => {
    await lockDomainSwitch(transaction, ctx, domainId);
    const restoring = await transaction.domain.count({
      where: { id: domainId, lifecycle: "RESTORING" },
    });
    if (restoring === 0) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
    const now = new Date();
    await transaction.domain.update({
      where: { id: domainId },
      data: { lifecycle: "ACTIVE", archivedAt: null, restoreStartedAt: null },
    });
    // Addresses in use before the archive are in use again; retired ones stay retired.
    const addresses = await transaction.account.updateMany({
      where: { domainId, deletedAt: null, retiredAt: null },
      data: { isActive: true, archivedAt: null },
    });
    if (domain.receivingConnectionId) {
      // Mail received since the restore began (after the boundary) comes in.
      await enqueueJob(transaction, ctx, {
        queue: "maintenance",
        type: "mail.catch_up_domain",
        payload: { domainId },
        idempotencyKey: `restore-catch-up:${domainId}:${now.getTime()}`,
        runAt: now,
      });
    }
    await appendAuditEvent(transaction, ctx, {
      action: "domain.restore",
      targetType: "domain",
      targetId: domainId,
      safeMetadata: { domainId, mailboxCount: addresses.count },
      recovery: { reversible: true },
    });
  });
  return { lifecycle: "ACTIVE", errorCode: null };
}

/** The owner cancels an unfinished restore: archived again, names free. */
export async function cancelRestore(ctx: RequestContext, domainId: string) {
  await prisma.$transaction(async (transaction) => {
    await lockDomainSwitch(transaction, ctx, domainId);
    const now = new Date();
    if (!(await cancelRestoreIn(transaction, ctx, domainId, now))) {
      // Already archived again (a repeat, or the day ran out): nothing to do.
      const archived = await transaction.domain.count({
        where: { id: domainId, lifecycle: "ARCHIVED" },
      });
      if (archived === 0) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
      return;
    }
    await appendAuditEvent(transaction, ctx, {
      action: "domain.restore.cancel",
      targetType: "domain",
      targetId: domainId,
      safeMetadata: { domainId },
      recovery: { reversible: true },
    });
  });
  return findDomainView(ctx, domainId);
}

// ------------------------------------------------------------ cleanup

async function cleanupPending(ctx: RequestContext, domainId: string) {
  const setups = await prisma.domainProviderSetup.findMany({
    where: { domainId },
    select: { providerState: true },
  });
  if (setups.some((setup) => Boolean(ownState(setup.providerState).removing))) return true;
  const dns = await prisma.dnsRecordChange.count({
    where: { domainId, undoRequestedAt: { not: null }, undoneAt: null },
  });
  return dns > 0;
}

/** Runs the cleanup just asked for; a failure is reported, not thrown. */
async function cleanupAfter(ctx: RequestContext, domainId: string): Promise<LifecycleResult["cleanup"]> {
  if (!(await cleanupPending(ctx, domainId))) return { pending: false, errorCode: null };
  try {
    return await finishDomainCleanup(ctx, domainId);
  } catch (error) {
    const mapped = providerError(error);
    return { pending: true, errorCode: mapped.code };
  }
}

/**
 * Undoes one setup at its provider: its webhook; then what batmail made
 * there only for this domain; then the provider's own domain, only if the
 * owner ticked it and batmail created it. An adopted one is given back
 * with the directions it had. One whose history is unknown stays.
 */
async function undoSetupAtProvider(domainName: string, setup: SetupRow, ctx: RequestContext) {
  const call = <T>(promise: Promise<T>) => providerCall(ctx, domainName, promise);
  const provider = await setupProviderFor(ctx, setup.connectionId);
  if (setup.webhookId) await call(provider.removeWebhook(setup.webhookId));
  const own = ownState(setup.providerState);
  let providerDomainId = setup.providerDomainId;
  let known = true;
  if (!providerDomainId) {
    known = false;
    if (provider.domainIdIsName) {
      providerDomainId = domainName;
    } else {
      const found = await call(provider.findDomainByName(domainName));
      if (!found) return { providerDomainDeleted: false }; // Confirmed absent.
      providerDomainId = found.id;
    }
  }
  if (provider.removeOwnResources) {
    await call(provider.removeOwnResources(providerDomainId));
  } else if (!provider.removeDeletesDomain) {
    await call(provider.removeDomain(providerDomainId));
  }
  if (known && own.deleteProviderDomain && own.createdHere && provider.deleteProviderDomain) {
    await call(provider.deleteProviderDomain(providerDomainId));
    return { providerDomainDeleted: true };
  }
  if (known && own.adoptedWith && provider.releaseDomain) {
    await call(provider.releaseDomain(providerDomainId, own.adoptedWith));
  }
  return { providerDomainDeleted: false };
}

/**
 * Undoes the DNS changes the owner ticked, planned again against the
 * live zone: each is done only while the record is exactly as batmail left
 * it and no domain in use needs it. What is done (or found gone) is marked
 * undone; what isn't is handed back to the owner, listed with why.
 */
async function undoDnsChanges(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  domainName: string,
  domainId: string,
  setups: SetupRow[],
  changes: UndoableDnsChange[],
) {
  const host = await dnsHostFor(ctx, setups, domainName);
  const protect = await protectedDnsRecords(transaction, domainId);
  const result = await providerCall(ctx, domainName, host.applyUndo(domainName, changes, protect));
  const now = new Date();
  const done = result.steps.filter((step) => step.done).map((step) => step.id);
  const left = result.steps.filter((step) => !step.done).map((step) => step.id);
  if (done.length > 0) {
    await transaction.dnsRecordChange.updateMany({
      where: { id: { in: done } },
      data: { undoneAt: now },
    });
  }
  if (left.length > 0) {
    await transaction.dnsRecordChange.updateMany({
      where: { id: { in: left } },
      data: { undoRequestedAt: null },
    });
  }
  const count = (action: DnsUndoStep["action"]) =>
    result.steps.filter((step) => step.action === action && step.done).length;
  await appendAuditEvent(transaction, ctx, {
    action: "domain.dns.cloudflare.undo",
    targetType: "domain",
    targetId: domainId,
    safeMetadata: {
      domainId,
      dnsProvider: "cloudflare",
      dnsDeleteCount: count("DELETE"),
      dnsEditCount: count("REVERT"),
      pendingCount: left.length,
    },
    recovery: { reversible: false },
  });
}

/**
 * Does the cleanup the owner ticked on an archived or deleted domain; a
 * setup is done only once its provider confirmed. `keep` lists setups whose
 * cleanup the owner gives up on (they stay at the provider as they are).
 *
 * One cleanup per domain at a time, and it holds the install-wide name
 * lock throughout: adding or restoring the name is refused meanwhile, and
 * it refuses to run at all while another domain of the name is in use. A
 * provider call that outlives its timeout is still waited for, up to the
 * transaction's limit, so it can't land after a new domain took the name.
 */
export async function finishDomainCleanup(
  ctx: RequestContext,
  domainId: string,
  input: { keep?: string[] } = {},
): Promise<LifecycleResult["cleanup"]> {
  return prisma.$transaction(
    async (transaction) => {
      const [{ locked }] = await transaction.$queryRaw<Array<{ locked: boolean }>>`
        SELECT pg_try_advisory_xact_lock(
          hashtextextended(${`domain-cleanup:${domainId}`}, 0)
        ) AS locked
      `;
      if (!locked) throw new DomainControlError("DOMAIN_CLEANUP_BUSY", 409);
      const domain = await transaction.domain.findFirst({
        where: { id: domainId, lifecycle: { in: ["ARCHIVED", "DELETED"] } },
        select: { name: true, lifecycle: true, providerSetups: { select: setupSelect, orderBy: setupOrder } },
      });
      if (!domain) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
      await lockDomainName(transaction, domain.name);
      const kept = new Set(input.keep ?? []);
      const held = await nameHeldElsewhere(transaction, domain.name, domainId);
      // DNS first, as batmail left it. Given up on, or a domain of
      // the name in use now: the records stay, for the owner.
      const dnsRequested = await undoableChanges(transaction, ctx, domainId, true);
      const dnsGivenUp = dnsRequested.filter((change) => held || kept.has(dnsOptionId(change.id)));
      if (dnsGivenUp.length > 0) {
        await transaction.dnsRecordChange.updateMany({
          where: { id: { in: dnsGivenUp.map((change) => change.id) } },
          data: { undoRequestedAt: null },
        });
      }
      const dnsPending = dnsRequested.filter((change) => !dnsGivenUp.includes(change));
      const pending: SetupRow[] = [];
      for (const setup of domain.providerSetups) {
        const own = ownState(setup.providerState);
        if (!own.removing) continue;
        // Given up, superseded, or a domain of the name in use now: never
        // touched at the provider; forgotten (deleted) or kept (archived).
        if (kept.has(setup.id) || own.superseded || held) {
          if (domain.lifecycle === "DELETED") await forgetSetup(transaction, ctx, domainId, setup);
          else await dropSetupState(transaction, ctx, setup.id, ["removing", "deleteProviderDomain"]);
          continue;
        }
        pending.push(setup);
      }
      if (
        held &&
        pending.length === 0 &&
        (dnsGivenUp.length > 0 || domain.providerSetups.some((setup) => ownState(setup.providerState).removing))
      ) {
        return { pending: false, errorCode: "DOMAIN_NAME_IN_USE" };
      }
      if (pending.length === 0 && dnsPending.length === 0) return { pending: false, errorCode: null };
      // A call for this name may still change the provider: wait for it.
      if (providerWorkRunning(ctx, domain.name)) {
        throw new DomainControlError("DOMAIN_CLEANUP_BUSY", 409);
      }
      const stillRunning: Promise<unknown>[] = [];
      let failed = null as DomainControlError | null;
      if (dnsPending.length > 0) {
        try {
          await undoDnsChanges(transaction, ctx, domain.name, domainId, domain.providerSetups, dnsPending);
        } catch (error) {
          failed = error instanceof ProviderCallTimeout ? providerError(error) : dnsProviderError(error);
          logPrivateError("domain_cleanup_dns_failed", {
            domainId,
            errorCode: failed.code,
          });
          if (error instanceof ProviderCallTimeout) stillRunning.push(error.pending);
        }
      }
      for (const setup of pending) {
        let outcome: { providerDomainDeleted: boolean };
        try {
          outcome = await undoSetupAtProvider(domain.name, setup, ctx);
        } catch (error) {
          failed ??= providerError(error);
          logPrivateError("domain_cleanup_provider_failed", {
            domainId,
            provider: setup.provider,
            errorCode: error instanceof MailProviderError || error instanceof DomainControlError ? error.code : "DOMAIN_CLEANUP_FAILED",
          });
          if (error instanceof ProviderCallTimeout) {
            stillRunning.push(error.pending);
            break;
          }
          continue;
        }
        if (domain.lifecycle === "DELETED" || outcome.providerDomainDeleted) {
          await forgetSetup(transaction, ctx, domainId, setup);
        } else {
          // An archive keeps the setup (and the provider's domain id) for
          // restoring; what was made at the provider is gone.
          await transaction.domainProviderSetup.update({
            where: { id: setup.id },
            data: { webhookId: null, webhookSecretVaultItemId: null, webhookStatus: "MISSING", webhookLastValidAt: null },
          });
          if (setup.webhookSecretVaultItemId) {
            await transaction.vaultItem.deleteMany({
              where: { id: setup.webhookSecretVaultItemId },
            });
          }
          await dropSetupState(transaction, ctx, setup.id, ["removing", "deleteProviderDomain"]);
        }
        await appendAuditEvent(transaction, ctx, {
          action: "domain.provider_setup.cleanup",
          targetType: "domain",
          targetId: domainId,
          safeMetadata: {
            domainId,
            provider: setup.provider as ProviderName,
            providerDomainDeleted: outcome.providerDomainDeleted,
          },
          recovery: { reversible: false },
        });
      }
      if (stillRunning.length > 0) {
        await Promise.race([
          Promise.allSettled(stillRunning),
          new Promise((resolve) => setTimeout(resolve, lifecycleTimings.settleMs)),
        ]);
      }
      return { pending: failed !== null, errorCode: failed?.code ?? null };
    },
    { maxWait: 10_000, timeout: CLEANUP_TIMEOUT_MS },
  );
}

/** Verify for a domain in use, or for one being restored (which then activates). */
export async function verifyDomainOrRestore(ctx: RequestContext, domainId: string) {
  const domain = await prisma.domain.findFirst({
    where: { id: domainId },
    select: { lifecycle: true },
  });
  if (domain?.lifecycle === "RESTORING") {
    const result = await verifyRestore(ctx, domainId);
    return { view: await findDomainView(ctx, domainId), restore: result };
  }
  return { view: await startDomainCheck(ctx, domainId), restore: null };
}

/** The view of every domain left to a restore helper: re-exported for routes. */
export { findDomainView };
