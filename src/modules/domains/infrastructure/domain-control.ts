import crypto from "node:crypto";
import type {
  DomainVerificationStatus,
  Prisma,
} from "@/generated/prisma/client";
import { getWebEnvironment } from "@/platform/config/web-environment";
import { prisma } from "@/platform/db/prisma";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import type { RequestContext } from "@/platform/context";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import { lockDomainSwitch, tryLockDomainName } from "@/modules/domains/infrastructure/domain-lock";
import { hasDnsTokens, hostCovering, savedDnsHosts } from "@/modules/domains/infrastructure/dns-token-store";
import { CONFIGURABLE, NAME_HOLDING, RESTORE_RESERVATION_MS } from "@/modules/domains/domain/lifecycle";
import type { DomainLifecycle } from "@/generated/prisma/enums";
import {
  beginProviderWork,
  providerWorkRunning,
} from "@/modules/domains/application/domain-provider-work";
import {
  createVaultItem,
  deleteVaultItem,
  getVaultProvider,
} from "@/platform/vault/infrastructure/vault-items";
import { resolveSetupWebhookSecret } from "@/platform/vault/infrastructure/domain-secrets";
import type {
  ProviderDnsRecord,
  ProviderDomainSnapshot,
  ProviderWebhookSnapshot,
} from "@/platform/email-providers/mail-provider";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import type {
  DomainSetupProvider,
  ProviderName,
} from "@/platform/email-providers/capabilities";
import {
  activeCredentialId,
  lockConnection,
  pickConnection,
  readConnectionSecretForOperator,
  ProviderConnectionError,
  resolveConnectionAdapter,
} from "@/modules/providers";
import {
  isSupportedProvider,
  fetchesMail,
  usesNoticeQueue,
  webhookSecretPurposeFor,
} from "@/platform/email-providers/registry";
import { CloudflareDnsProvider } from "@/platform/email-providers/cloudflare/cloudflare-dns-provider";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import { SUGGESTED_DMARC, SUGGESTED_DMARC_NO_SENDING } from "@/modules/domains/domain/auth-health";
import { checkDomainAuthentication, DomainAuthenticationError } from "@/modules/domains/infrastructure/domain-authentication";
import { zoneDns } from "@/modules/domains/infrastructure/system-dns";
import { parseCloudflareCredential } from "@/platform/email-providers/cloudflare/cloudflare-api";
import {
  DnsProviderError,
  isDmarcValue,
  type DnsRecordChange,
  type DnsReconciliationPlan,
} from "@/platform/email-providers/dns-provider";

const setupSelect = {
  id: true,
  provider: true,
  connectionId: true,
  providerDomainId: true,
  region: true,
  verificationStatus: true,
  verificationCheckedAt: true,
  sendingEnabled: true,
  receivingEnabled: true,
  webhookId: true,
  webhookSecretVaultItemId: true,
  webhookStatus: true,
  webhookEndpoint: true,
  webhookEvents: true,
  webhookCheckedAt: true,
  webhookLastValidAt: true,
  providerState: true,
  archivedAt: true,
  connection: {
    select: { name: true, credentials: { where: { status: "ACTIVE" }, select: { keyHint: true } } },
  },
} satisfies Prisma.DomainProviderSetupSelect;

const connectionSummary = {
  select: { id: true, provider: true, name: true },
} as const;

const domainControlSelect = {
  id: true,
  name: true,
  verified: true,
  verificationStatus: true,
  verificationCheckedAt: true,
  dnsCheckStartedAt: true,
  dnsCheckedAt: true,
  dnsCheckNextAt: true,
  sendingEnabled: true,
  receivingEnabled: true,
  receivingConnectionId: true,
  sendingConnectionId: true,
  receivingConnection: connectionSummary,
  sendingConnection: connectionSummary,
  createdAt: true,
  updatedAt: true,
  lifecycle: true,
  archivedAt: true,
  deletedAt: true,
  restoreStartedAt: true,
  providerSetups: { orderBy: { provider: "asc" }, select: setupSelect },
  dnsRecords: {
    orderBy: [{ providerRecord: "asc" }, { name: "asc" }],
    select: {
      id: true,
      setupId: true,
      providerRecord: true,
      name: true,
      type: true,
      value: true,
      ttl: true,
      priority: true,
      status: true,
      checkedAt: true,
      lookupStatus: true,
      lookupValue: true,
    },
  },
  _count: { select: { dnsRecordChanges: true } },
} satisfies Prisma.DomainSelect;

type DomainControlRecord = Prisma.DomainGetPayload<{
  select: typeof domainControlSelect;
}>;
type SetupRecord = Prisma.DomainProviderSetupGetPayload<{
  select: typeof setupSelect;
}>;

export type DomainControlView = ReturnType<typeof toDomainControlView>;

export class DomainControlError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    /** The addresses that stop a restore, named for the owner. */
    public readonly addresses?: string[],
  ) {
    super(code);
    this.name = "DomainControlError";
  }
}

export type DirectionChoice = {
  provider: string;
  connectionId?: string | null;
} | null;

/** State batmail itself keeps on a setup, beside the provider's ids. */
export type RetiredRecord = { type: string; name: string; value: string; priority: number | null };

export type OwnSetupState = {
  /** The old receiving provider during a switch: it still takes mail. */
  keepReceiving?: boolean;
  /** The old sending provider during a switch: frozen sends still go out. */
  keepSending?: boolean;
  /** After a switch, catch-up keeps reading it until then (ISO time). */
  drainUntil?: string;
  /** Records a switch made unnecessary, until the owner says they're gone. */
  retiredRecords?: RetiredRecord[];
  /** Names the switch the old setups belong to; Finish must name it. */
  switchId?: string;
  /**
   * The domain was archived or deleted with "remove what batmail set up"
   * ticked: still to be undone at the provider.
   */
  removing?: boolean;
  /**
   * A newer domain of the same name took this provider over (start afresh,
   * or another archive restored): this archive's setup is never cleaned up
   * at the provider, only forgotten.
   */
  superseded?: boolean;
  /**
   * batmail created the provider's domain (rather than adopting one that
   * existed): only then does removal delete it.
   */
  createdHere?: boolean;
  /**
   * The directions an adopted provider domain had before batmail took it:
   * removal puts them back. Absent on a created domain, and
   * on setups whose history is unknown.
   */
  adoptedWith?: Capabilities;
  /** Removing the domain: the owner left the provider's own domain ticked. */
  deleteProviderDomain?: boolean;
};

type Capabilities = { sendingEnabled: boolean; receivingEnabled: boolean };

function capabilitiesOf(value: unknown): Capabilities | null {
  const item = (value && typeof value === "object" ? value : null) as Record<string, unknown> | null;
  return item && typeof item.sendingEnabled === "boolean" && typeof item.receivingEnabled === "boolean"
    ? { sendingEnabled: item.sendingEnabled, receivingEnabled: item.receivingEnabled }
    : null;
}

/** What a new setup records about who made the provider's domain. */
function ownershipOf(item: { created: boolean; before: Capabilities | null }): OwnSetupState {
  if (item.created) return { createdHere: true };
  return item.before ? { adoptedWith: item.before } : {};
}

const DRAIN_DAYS = 14;
/** A Finish, provider calls included (each has its own timeout). */
const FINISH_TIMEOUT_MS = 2 * 60 * 1000;

function recordList(value: unknown): RetiredRecord[] {
  return Array.isArray(value)
    ? (value as unknown[]).filter(
        (record): record is RetiredRecord =>
          Boolean(record) &&
          typeof (record as RetiredRecord).type === "string" &&
          typeof (record as RetiredRecord).name === "string" &&
          typeof (record as RetiredRecord).value === "string",
      )
    : [];
}

export function ownState(state: unknown): OwnSetupState {
  const value = (state && typeof state === "object" ? state : {}) as Record<string, unknown>;
  const retired = recordList(value.retiredRecords);
  return {
    ...(value.keepReceiving === true ? { keepReceiving: true } : {}),
    ...(value.keepSending === true ? { keepSending: true } : {}),
    ...(typeof value.drainUntil === "string" ? { drainUntil: value.drainUntil } : {}),
    ...(retired.length > 0 ? { retiredRecords: retired } : {}),
    ...(typeof value.switchId === "string" ? { switchId: value.switchId } : {}),
    ...(value.removing === true ? { removing: true } : {}),
    ...(value.createdHere === true ? { createdHere: true } : {}),
    ...(capabilitiesOf(value.adoptedWith) ? { adoptedWith: capabilitiesOf(value.adoptedWith)! } : {}),
    ...(value.deleteProviderDomain === true ? { deleteProviderDomain: true } : {}),
  };
}

/**
 * Setup state is written key by key, never as a whole copied object, so a
 * write can't drop keys another transaction just added. The
 * provider's own ids and notes are merged over; batmail's keys are set or
 * removed one by one.
 */
export async function mergeSetupState(
  transaction: Pick<Prisma.TransactionClient, "$executeRaw">,
  ctx: RequestContext,
  setupId: string,
  patch: Record<string, unknown>,
) {
  if (Object.keys(patch).length === 0) return;
  await transaction.$executeRaw`
    UPDATE public.domain_provider_setups
    SET provider_state = provider_state || ${JSON.stringify(patch)}::jsonb
    WHERE id = ${setupId}::uuid
  `;
}

export async function dropSetupState(
  transaction: Pick<Prisma.TransactionClient, "$executeRaw">,
  ctx: RequestContext,
  setupId: string,
  keys: string[],
) {
  await transaction.$executeRaw`
    UPDATE public.domain_provider_setups
    SET provider_state = provider_state - ${keys}::text[]
    WHERE id = ${setupId}::uuid
  `;
}

/** The provider's part of a snapshot's state: never batmail's own keys. */
function providerPart(state: Record<string, unknown> | undefined) {
  const value = { ...(state ?? {}) };
  for (const key of [
    "keepReceiving",
    "keepSending",
    "drainUntil",
    "retiredRecords",
    "switchId",
    "finishing",
    "removing",
    "superseded",
    "createdHere",
    "adoptedWith",
    // Older DNS choices; dns_record_changes keeps them now.
    "removeRecords",
    "deleteProviderDomain",
  ]) {
    delete value[key];
  }
  return value;
}

/**
 * Takes the domain's lock and checks, under it, that the domain is still in
 * a state its setup may change in (active, or being restored): every write
 * to a domain's setup goes through this, so nothing lands on a domain
 * archived or deleted meanwhile.
 */
export async function lockLiveDomain(
  transaction: Pick<Prisma.TransactionClient, "$executeRaw" | "domain">,
  ctx: RequestContext,
  domainId: string,
  states: DomainLifecycle[] = CONFIGURABLE,
) {
  await lockDomainSwitch(transaction, ctx, domainId);
  const live = await transaction.domain.count({ where: { id: domainId, lifecycle: { in: states } } });
  if (live === 0) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
}

/**
 * Keeps "no longer needed" honest: a record any setup of the
 * domain needs again is taken off every list. Runs under the domain lock,
 * after the domain's records changed.
 */
async function pruneRetiredRecords(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  domainId: string,
) {
  await lockDomainSwitch(transaction, ctx, domainId);
  const [setups, records] = await Promise.all([
    transaction.domainProviderSetup.findMany({
      where: { domainId },
      select: { id: true, providerState: true },
    }),
    transaction.domainDnsRecord.findMany({
      where: { domainId },
      select: { type: true, name: true, value: true, priority: true },
    }),
  ]);
  const needed = new Set(records.map((record) => recordKey(record)));
  for (const setup of setups) {
    const retired = ownState(setup.providerState).retiredRecords ?? [];
    if (retired.length === 0) continue;
    const kept = retired.filter((record) => !needed.has(recordKey(record)));
    if (kept.length === retired.length) continue;
    if (kept.length === 0) await dropSetupState(transaction, ctx, setup.id, ["retiredRecords"]);
    else await mergeSetupState(transaction, ctx, setup.id, { retiredRecords: kept });
  }
}

/**
 * The unfinished switch's id. A switch started before ids existed gets a
 * stable one from the domain and its old setups, so it can still be
 * finished; any new switch writes a real one.
 */
function currentSwitchId(domainId: string, setups: Array<{ id: string; providerState?: unknown }>) {
  const old = setups.filter((setup) => isSwitching(setup.providerState));
  if (old.length === 0) return null;
  const stored = old.map((setup) => ownState(setup.providerState).switchId).find(Boolean);
  if (stored) return stored;
  const hex = crypto
    .createHash("sha256")
    .update(`legacy-switch:${domainId}:${old.map((setup) => setup.id).sort().join(",")}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function isSwitching(state: unknown) {
  const own = ownState(state);
  return Boolean(own.keepReceiving || own.keepSending);
}

/** What a setup should do now: its current directions, plus receiving while a switch is unfinished. */
function wantedFor(
  domain: { receivingConnectionId: string | null; sendingConnectionId: string | null },
  setup: { connectionId: string; providerState?: unknown },
) {
  const current = wanted(domain, setup.connectionId);
  const own = ownState(setup.providerState);
  return {
    receivingEnabled: current.receivingEnabled || Boolean(own.keepReceiving),
    sendingEnabled: current.sendingEnabled || Boolean(own.keepSending),
  };
}

/** The provider's own notes the domain screen shows (no ids). */
function publicState(state: unknown) {
  const value = (state && typeof state === "object" ? state : {}) as Record<string, unknown>;
  return {
    canReceive: value.canReceive === undefined ? null : Boolean(value.canReceive),
    canSend: value.canSend === undefined ? null : Boolean(value.canSend),
    sendingNote: typeof value.sendingNote === "string" ? value.sendingNote : null,
    receivingNote: typeof value.receivingNote === "string" ? value.receivingNote : null,
    routingStatus: typeof value.routingStatus === "string" ? value.routingStatus : null,
    region: typeof value.region === "string" ? value.region : null,
    sandbox: value.sandbox === undefined ? null : Boolean(value.sandbox),
  };
}

function cloudflareDnsProvider() {
  const configuration = getWebEnvironment().cloudflareDns;
  if (!configuration) {
    throw new DomainControlError("DNS_PROVIDER_NOT_CONFIGURED", 409);
  }
  return new CloudflareDnsProvider(
    configuration.token,
    configuration.accountId,
  );
}

export function isCloudflareDnsConfigured() {
  try {
    return Boolean(getWebEnvironment().cloudflareDns);
  } catch {
    // Outside the web (worker, scripts, tests) there is no install token.
    return false;
  }
}

function toDomainControlView(domain: DomainControlRecord, dnsTokenSaved: boolean) {
  const recordsFor = (setupId: string) =>
    domain.dnsRecords.filter((record) => record.setupId === setupId);
  return {
    id: domain.id,
    name: domain.name,
    verification: {
      status: domain.verificationStatus,
      checkedAt: domain.verificationCheckedAt,
    },
    // Batmail's own look at the records: started by the owner, then repeated
    // until the domain is verified or the time for it is over.
    dnsCheck: {
      startedAt: domain.dnsCheckStartedAt,
      checkedAt: domain.dnsCheckedAt,
      nextAt: domain.verified ? null : domain.dnsCheckNextAt,
    },
    capabilities: {
      sending: domain.sendingEnabled,
      receiving: domain.receivingEnabled,
    },
    receiving: domain.receivingConnection,
    sending: domain.sendingConnection,
    setups: domain.providerSetups.map((setup) => ({
      id: setup.id,
      provider: setup.provider,
      connectionId: setup.connectionId,
      connectionName: setup.connection.name,
      keyHint: setup.connection.credentials[0]?.keyHint ?? null,
      providerDomainId: setup.providerDomainId,
      region: setup.region,
      // What this setup serves for the domain right now.
      serves: {
        receiving:
          domain.receivingConnectionId === setup.connectionId ||
          Boolean(ownState(setup.providerState).keepReceiving),
        sending:
          domain.sendingConnectionId === setup.connectionId ||
          Boolean(ownState(setup.providerState).keepSending),
      },
      // The old provider of an unfinished switch.
      switching: isSwitching(setup.providerState),
      // A provider no longer used at all.
      retired:
        domain.receivingConnectionId !== setup.connectionId &&
        domain.sendingConnectionId !== setup.connectionId &&
        !isSwitching(setup.providerState),
      // Records a finished switch made unnecessary.
      retiredRecords: ownState(setup.providerState).retiredRecords ?? [],
      notes: publicState(setup.providerState),
      verification: {
        status: setup.verificationStatus,
        checkedAt: setup.verificationCheckedAt,
      },
      capabilities: {
        sending: setup.sendingEnabled,
        receiving: setup.receivingEnabled,
      },
      webhook: {
        // A queue (SES) needs no signing secret: reading it takes the key.
        configured: Boolean(
          setup.webhookId && (setup.webhookSecretVaultItemId || usesNoticeQueue(setup.provider)),
        ),
        throughQueue: usesNoticeQueue(setup.provider),
        // No webhook, and none needed: the worker fetches the mail itself.
        fetched: fetchesMail(setup.provider) && !setup.webhookId,
        status: setup.webhookStatus,
        endpoint: setup.webhookEndpoint,
        events: setup.webhookEvents,
        checkedAt: setup.webhookCheckedAt,
        lastValidAt: setup.webhookLastValidAt,
        secretStored: Boolean(setup.webhookSecretVaultItemId),
      },
      dnsRecords: recordsFor(setup.id),
    })),
    dnsRecords: domain.dnsRecords,
    // The switch a Finish confirms.
    switchId: currentSwitchId(domain.id, domain.providerSetups),
    // "Fix DNS" works through the install's Cloudflare token, the domain's
    // own Cloudflare connection, or a saved token once it was used for it.
    dnsAutomation:
      isCloudflareDnsConfigured() ||
      (dnsTokenSaved && domain._count.dnsRecordChanges > 0) ||
      domain.providerSetups.some((setup) => setup.provider === "cloudflare"),
    // Where the domain is in its life, and whether cleanup the owner
    // asked for is still to be done at a provider ("Finish cleanup").
    lifecycle: domain.lifecycle,
    archivedAt: domain.archivedAt,
    deletedAt: domain.deletedAt,
    restoreStartedAt: domain.restoreStartedAt,
    cleanupPending: domain.providerSetups.some((setup) => Boolean(ownState(setup.providerState).removing)),
    createdAt: domain.createdAt,
    updatedAt: domain.updatedAt,
  };
}

export async function findDomainView(ctx: RequestContext, id: string) {
  const domain = await prisma.domain.findFirst({
    where: { id },
    select: domainControlSelect,
  });
  if (!domain) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
  return (await withLifecycleCounts(ctx, [toDomainControlView(domain, await hasDnsTokens())]))[0];
}

/**
 * What an archive waits on (mail accepted and still to be delivered) and
 * whether a deleted domain's content is still being purged: it is
 * shown as "Deleting" until that is done.
 */
async function withLifecycleCounts<T extends { id: string; lifecycle: DomainLifecycle }>(
  ctx: RequestContext,
  views: T[],
) {
  const archiving = views.filter((view) => view.lifecycle === "ARCHIVING").map((view) => view.id);
  const deleted = views.filter((view) => view.lifecycle === "DELETED").map((view) => view.id);
  const [receipts, purging] = await Promise.all([
    archiving.length === 0
      ? []
      : prisma.inboundReceipt.groupBy({
          by: ["domainId"],
          where: { domainId: { in: archiving }, status: { notIn: ["completed", "discarded"] } },
          _count: { _all: true },
        }),
    deleted.length === 0
      ? []
      : prisma.account.findMany({
          where: {
            domainId: { in: deleted },
            mailboxItems: { some: { message: { status: "PURGE_PENDING" } } },
          },
          select: { domainId: true },
          distinct: ["domainId"],
        }),
  ]);
  const open = new Map(receipts.map((row) => [row.domainId, row._count._all]));
  const purgingIds = new Set(purging.map((row) => row.domainId));
  return views.map((view) => ({
    ...view,
    openReceipts: open.get(view.id) ?? 0,
    purgePending: purgingIds.has(view.id),
  }));
}

export async function listDomainControl(ctx: RequestContext) {
  const domains = await prisma.domain.findMany({
    // A deleted domain stays listed ("Deleting") only while its cleanup at
    // a provider or the purge of its content is unfinished.
    where: {
      OR: [
        { lifecycle: { not: "DELETED" } },
        { providerSetups: { some: {} } },
        { accounts: { some: { mailboxItems: { some: { message: { status: "PURGE_PENDING" } } } } } },
      ],
    },
    orderBy: { name: "asc" },
    select: domainControlSelect,
  });
  const dnsTokenSaved = await hasDnsTokens();
  return withLifecycleCounts(ctx, domains.map((domain) => toDomainControlView(domain, dnsTokenSaved)));
}

export function providerError(error: unknown): DomainControlError {
  if (error instanceof DomainControlError) return error;
  if (error instanceof ProviderConnectionError) {
    return new DomainControlError(
      error.code === "CONNECTION_NOT_FOUND"
        ? "DOMAIN_CONNECTION_NOT_FOUND"
        : error.code,
      error.status,
    );
  }
  if (error instanceof MailProviderError) {
    // Refusals the owner can act on, named plainly.
    if (error.code === "SES_REGION_CANNOT_RECEIVE") {
      return new DomainControlError("DOMAIN_PROVIDER_REGION_CANNOT_RECEIVE", 422);
    }
    if (error.code === "RESEND_DOMAIN_LIMIT_REACHED") {
      return new DomainControlError("DOMAIN_PROVIDER_LIMIT_REACHED", 422);
    }
    if (error.code === "RESEND_DOMAIN_REGISTERED_ELSEWHERE") {
      return new DomainControlError("DOMAIN_PROVIDER_REGISTERED_ELSEWHERE", 409);
    }
    if (error.code === "SES_RECEIPT_RULE_IN_USE" || error.code === "CLOUDFLARE_CATCH_ALL_IN_USE") {
      return new DomainControlError("DOMAIN_RECEIVING_IN_USE", 409);
    }
    if (error.reason === "INVALID_CREDENTIAL") {
      return new DomainControlError("DOMAIN_PROVIDER_INVALID_CREDENTIAL", 422);
    }
    if (error.reason === "INSUFFICIENT_PERMISSION") {
      return new DomainControlError("DOMAIN_PROVIDER_PERMISSION_DENIED", 422);
    }
    if (error.reason === "INVALID_INPUT") {
      return new DomainControlError("DOMAIN_PROVIDER_INVALID_DOMAIN", 422);
    }
    return new DomainControlError(
      error.retryable
        ? "DOMAIN_PROVIDER_TEMPORARILY_UNAVAILABLE"
        : "DOMAIN_PROVIDER_REJECTED",
      error.retryable ? 503 : 502,
    );
  }
  return new DomainControlError("DOMAIN_CONTROL_FAILED", 500);
}

export function dnsProviderError(error: unknown): DomainControlError {
  if (error instanceof DomainControlError) return error;
  if (error instanceof DnsProviderError) {
    const mapped = {
      INVALID_CREDENTIAL: ["DNS_PROVIDER_INVALID_CREDENTIAL", 422],
      INSUFFICIENT_PERMISSION: ["DNS_PROVIDER_PERMISSION_DENIED", 422],
      ZONE_NOT_FOUND: ["DNS_PROVIDER_ZONE_NOT_FOUND", 409],
      CONFLICT: ["DNS_RECORD_CONFLICT", 409],
      TEMPORARY: ["DNS_PROVIDER_TEMPORARILY_UNAVAILABLE", 503],
      REJECTED: ["DNS_PROVIDER_REJECTED", 502],
    } as const;
    const [code, status] = mapped[error.code];
    return new DomainControlError(code, status);
  }
  return new DomainControlError("DNS_PROVIDER_FAILED", 500);
}

function dnsPlanCounts(plan: DnsReconciliationPlan) {
  const count = (action: string) =>
    plan.records.filter((record) => record.action === action).length;
  return {
    dnsCreateCount: count("CREATE"),
    dnsUpdateCount: count("UPDATE"),
    dnsUnchangedCount: count("UNCHANGED"),
    dnsConflictCount: count("CONFLICT"),
  };
}

const verificationRank: DomainVerificationStatus[] = [
  "FAILED",
  "PARTIALLY_FAILED",
  "PENDING",
  "PARTIALLY_VERIFIED",
  "NOT_STARTED",
  "UNKNOWN",
];

/** The domain's summary: verified when every setup is; each direction on when its provider says so. */
export function summarizeSetups(
  domain: { receivingConnectionId: string | null; sendingConnectionId: string | null },
  setups: Array<{
    connectionId: string;
    verificationStatus: DomainVerificationStatus;
    sendingEnabled: boolean;
    receivingEnabled: boolean;
  }>,
) {
  const used = setups.filter(
    (setup) =>
      setup.connectionId === domain.receivingConnectionId ||
      setup.connectionId === domain.sendingConnectionId,
  );
  const verified =
    used.length > 0 && used.every((setup) => setup.verificationStatus === "VERIFIED");
  const verificationStatus: DomainVerificationStatus = verified
    ? "VERIFIED"
    : (verificationRank.find((status) =>
        used.some((setup) => setup.verificationStatus === status),
      ) ?? "UNKNOWN");
  return {
    verified,
    verificationStatus,
    receivingEnabled: used.some(
      (setup) =>
        setup.connectionId === domain.receivingConnectionId && setup.receivingEnabled,
    ),
    sendingEnabled: used.some(
      (setup) =>
        setup.connectionId === domain.sendingConnectionId && setup.sendingEnabled,
    ),
  };
}

function dnsRecordRows(
  ctx: RequestContext,
  domainId: string,
  setupId: string,
  records: readonly ProviderDnsRecord[],
  checkedAt: Date,
) {
  return records.map((record) => ({
    domainId,
    setupId,
    providerRecord: record.record,
    name: record.name,
    type: record.type,
    value: record.value,
    ttl: record.ttl,
    priority: record.priority,
    status: record.status,
    checkedAt,
  }));
}

async function replaceSetupDnsRecords(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext, input: {
    domainId: string;
    setupId: string;
    records: readonly ProviderDnsRecord[];
    checkedAt: Date;
  },
) {
  // What Batmail's own lookup found stays with a record still asked for.
  const before = await transaction.domainDnsRecord.findMany({
    where: { setupId: input.setupId, lookupStatus: { not: null } },
    select: { type: true, name: true, value: true, priority: true, lookupStatus: true, lookupValue: true },
  });
  const lookups = new Map(
    before.map(({ lookupStatus, lookupValue, ...record }) => [recordKey(record), { lookupStatus, lookupValue }]),
  );
  await transaction.domainDnsRecord.deleteMany({
    where: { setupId: input.setupId },
  });
  const rows = dnsRecordRows(
    ctx,
    input.domainId,
    input.setupId,
    input.records,
    input.checkedAt,
  ).map((row) => ({ ...row, ...lookups.get(recordKey(row)) }));
  if (rows.length > 0) {
    await transaction.domainDnsRecord.createMany({ data: rows });
  }
}

async function refreshDomainSummary(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  domainId: string,
  checkedAt: Date,
) {
  const domain = await transaction.domain.findFirstOrThrow({
    where: { id: domainId },
    select: {
      receivingConnectionId: true,
      sendingConnectionId: true,
      providerSetups: {
        select: {
          connectionId: true,
          verificationStatus: true,
          sendingEnabled: true,
          receivingEnabled: true,
        },
      },
    },
  });
  const summary = summarizeSetups(domain, domain.providerSetups);
  await transaction.domain.update({
    where: { id: domainId },
    data: {
      ...summary,
      verificationCheckedAt: checkedAt,
      ...(summary.verified ? { dnsCheckNextAt: null } : {}),
    },
  });
  return summary;
}

/** What a domain asks of one connection: receiving, sending, or both. */
function wanted(
  domain: { receivingConnectionId: string | null; sendingConnectionId: string | null },
  connectionId: string,
) {
  return {
    receivingEnabled: domain.receivingConnectionId === connectionId,
    sendingEnabled: domain.sendingConnectionId === connectionId,
  };
}

async function setupProviderWithKey(ctx: RequestContext, connectionId: string) {
  const { adapter, credentialId } = await resolveConnectionAdapter(ctx, connectionId);
  if (!adapter.domainSetup) {
    throw new DomainControlError("DOMAIN_PROVIDER_UNSUPPORTED", 409);
  }
  return { domainSetup: adapter.domainSetup, credentialId };
}

export async function setupProviderFor(ctx: RequestContext, connectionId: string) {
  return (await setupProviderWithKey(ctx, connectionId)).domainSetup;
}

async function inspectWebhook(
  provider: DomainSetupProvider,
  providerWebhookId: string | null,
): Promise<ProviderWebhookSnapshot | null> {
  if (!providerWebhookId) return null;
  try {
    return await provider.getWebhook(providerWebhookId);
  } catch (error) {
    if (error instanceof MailProviderError) {
      return {
        provider: provider.name,
        id: providerWebhookId,
        endpoint: "",
        status: "ERROR",
        events: [],
      };
    }
    throw error;
  }
}

async function persistSetupInspection(ctx: RequestContext, input: {
  context: RequestContext;
  domainId: string;
  setup: { id: string; provider: string; providerState?: unknown };
  snapshot: ProviderDomainSnapshot;
  webhook: ProviderWebhookSnapshot | null;
  action: string;
}) {
  const checkedAt = new Date();
  await prisma.$transaction(async (transaction) => {
    await lockLiveDomain(transaction, ctx, input.domainId);
    await transaction.domainProviderSetup.update({
      where: { id: input.setup.id },
      data: {
        verificationStatus: input.snapshot.verificationStatus,
        verificationCheckedAt: checkedAt,
        region: input.snapshot.region,
        sendingEnabled: input.snapshot.sendingEnabled,
        receivingEnabled: input.snapshot.receivingEnabled,
        webhookStatus: input.webhook?.status ?? "MISSING",
        webhookEndpoint: input.webhook?.endpoint || null,
        webhookEvents: input.webhook?.events ?? [],
        webhookCheckedAt: checkedAt,
      },
    });
    await mergeSetupState(
      transaction,
      ctx,
      input.setup.id,
      providerPart(input.snapshot.state),
    );
    await replaceSetupDnsRecords(transaction, ctx, {
      domainId: input.domainId,
      setupId: input.setup.id,
      records: input.snapshot.records,
      checkedAt,
    });
    await pruneRetiredRecords(transaction, ctx, input.domainId);
    await refreshDomainSummary(
      transaction,
      ctx,
      input.domainId,
      checkedAt,
    );
    await appendAuditEvent(transaction, ctx, {
      ...input.context,
      action: input.action,
      targetType: "domain",
      targetId: input.domainId,
      safeMetadata: {
        domainId: input.domainId,
        provider: input.setup.provider as ProviderName,
        verificationStatus: input.snapshot.verificationStatus,
        webhookStatus: input.webhook?.status ?? "MISSING",
        dnsRecordCount: input.snapshot.records.length,
        sendingEnabled: input.snapshot.sendingEnabled,
        receivingEnabled: input.snapshot.receivingEnabled,
      },
    });
  });
}

/** Find or create the domain at the provider, with only the wanted capabilities. */
async function setUpAtProvider(
  provider: DomainSetupProvider,
  name: string,
  want: { receivingEnabled: boolean; sendingEnabled: boolean },
): Promise<{ snapshot: ProviderDomainSnapshot; created: boolean; before: Capabilities | null }> {
  let snapshot: ProviderDomainSnapshot;
  let created = false;
  try {
    const existing = await provider.findDomainByName(name);
    if (existing) {
      snapshot = existing;
    } else {
      snapshot = await provider.createDomain(name, {
        idempotencyKey: `batmail-domain-${crypto.createHash("sha256").update(name).digest("hex")}`,
        ...want,
      });
      created = true;
    }
  } catch (error) {
    if (!(error instanceof MailProviderError && error.retryable)) {
      throw providerError(error);
    }
    // The create may have landed: look again before giving up.
    try {
      const reconciled = await provider.findDomainByName(name);
      if (!reconciled) throw error;
      // Its earlier state is unknown: treated as adopted with no history.
      snapshot = reconciled;
    } catch (reconciliationError) {
      throw providerError(reconciliationError);
    }
  }
  // What an adopted domain had before batmail changes it.
  const before: Capabilities | null = created
    ? null
    : { sendingEnabled: snapshot.sendingEnabled, receivingEnabled: snapshot.receivingEnabled };
  const compensate = async () => {
    if (created) await provider.removeDomain(snapshot.id).catch(() => {});
  };
  if (snapshot.name !== name) {
    await compensate();
    throw new DomainControlError("DOMAIN_PROVIDER_NAME_MISMATCH", 409);
  }
  if (
    snapshot.sendingEnabled !== want.sendingEnabled ||
    snapshot.receivingEnabled !== want.receivingEnabled
  ) {
    try {
      snapshot = await provider.configureDomainCapabilities(snapshot.id, want);
    } catch (error) {
      await compensate();
      throw providerError(error);
    }
  }
  return { snapshot, created, before };
}

/**
 * Undoes one provider step of a create or switch that didn't commit: a
 * domain made for it is removed, an adopted one gets back the directions it
 * had.
 */
async function undoProviderStep(item: {
  domainSetup: DomainSetupProvider;
  snapshot: ProviderDomainSnapshot;
  created: boolean;
  before: Capabilities | null;
}) {
  if (item.created) {
    await item.domainSetup.removeDomain(item.snapshot.id);
  } else if (
    item.before &&
    (item.before.sendingEnabled !== item.snapshot.sendingEnabled ||
      item.before.receivingEnabled !== item.snapshot.receivingEnabled)
  ) {
    await item.domainSetup.configureDomainCapabilities(item.snapshot.id, item.before);
  }
}

export function isUniqueViolation(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    ((error as { code?: unknown }).code === "P2002" ||
      // Raised by Postgres through a raw query.
      (error as { meta?: { code?: unknown } }).meta?.code === "23505")
  );
}

/**
 * Cleanup the owner asked for on an archived or deleted domain of this name
 * is still to be done at a provider (the provider's resources are named
 * after the domain name). Adding or restoring the name waits for
 * it: it would undo the new setup too.
 */
export async function ensureNameFreeOfCleanup(
  database: Pick<Prisma.TransactionClient, "domainProviderSetup" | "dnsRecordChange">,
  name: string,
) {
  const setups = await database.domainProviderSetup.findMany({
    where: { domain: { name, lifecycle: { in: ["ARCHIVED", "DELETED"] } } },
    select: { providerState: true },
  });
  if (setups.some((setup) => ownState(setup.providerState).removing)) {
    throw new DomainControlError("DOMAIN_CLEANUP_UNFINISHED", 409);
  }
  // DNS the owner ticked to undo, not yet undone.
  const dns = await database.dnsRecordChange.count({
    where: { undoRequestedAt: { not: null }, undoneAt: null, domain: { name, lifecycle: { in: ["ARCHIVED", "DELETED"] } } },
  });
  if (dns > 0) throw new DomainControlError("DOMAIN_CLEANUP_UNFINISHED", 409);
}

/**
 * A domain of this name now uses these providers: every other archive of
 * the name keeps its setups with them for history but
 * never cleans them up at the provider, where they may now be the newer
 * domain's. Runs under the name lock.
 */
export async function supersedeOtherArchives(
  ctx: RequestContext, transaction: Prisma.TransactionClient,
  name: string,
  domainId: string,
  providers: string[],
) {
  if (providers.length === 0) return;
  const others = await transaction.domainProviderSetup.findMany({
    where: {
      provider: { in: [...new Set(providers)] },
      domainId: { not: domainId },
      domain: { name, lifecycle: { in: ["ARCHIVED", "ARCHIVING", "DELETED"] } },
    },
    select: { id: true, providerState: true },
  });
  for (const setup of others) {
    if (ownState(setup.providerState).superseded) continue;
    await mergeSetupState(transaction, ctx, setup.id, { superseded: true });
  }
}

/**
 * Cancels a restore: the domain is archived again, as it was, and the
 * names it reserved are free. Runs under the domain's lock.
 */
export async function cancelRestoreIn(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  domainId: string,
  now: Date,
) {
  const domain = await transaction.domain.findFirst({
    where: { id: domainId, lifecycle: "RESTORING" },
    select: { archivedAt: true },
  });
  if (!domain) return false;
  await transaction.domain.update({
    where: { id: domainId },
    data: {
      lifecycle: "ARCHIVED",
      archivedAt: domain.archivedAt ?? now,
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
    data: { archivedAt: domain.archivedAt ?? now, isActive: false },
  });
  await transaction.domainProviderSetup.updateMany({
    where: { domainId, archivedAt: null },
    data: { archivedAt: now },
  });
  return true;
}

/**
 * Restores left unfinished for a day give their names back: a
 * restore never holds a name for ever. Names are unique install-wide.
 * Runs under the name lock.
 */
export async function releaseStaleRestores(ctx: RequestContext, transaction: Prisma.TransactionClient, name: string, now = new Date()) {
  const stale = await transaction.domain.findMany({
    where: { name, lifecycle: "RESTORING", restoreStartedAt: { lt: new Date(now.getTime() - RESTORE_RESERVATION_MS) } },
    select: { id: true },
  });
  for (const domain of stale) {
    await lockDomainSwitch(transaction, ctx, domain.id);
    if (await cancelRestoreIn(transaction, ctx, domain.id, now)) {
      await appendAuditEvent(transaction, ctx, {
        action: "domain.restore.expire",
        targetType: "domain",
        targetId: domain.id,
        safeMetadata: { domainId: domain.id },
        recovery: { reversible: true },
      });
    }
  }
}

// A Resend webhook gets the events of every domain in its account, and an
// event is recorded for the one domain whose webhook delivered it first. So
// a webhook is only made while its domain has the connection to itself.
// Without webhooks any number of domains share one: mail is fetched and
// sorted by recipient.
const ONE_WEBHOOK_DOMAIN_PER_CONNECTION = new Set(["resend"]);

async function ensureConnectionFree(
  database: Pick<Prisma.TransactionClient, "domain" | "domainProviderSetup">,
  ctx: RequestContext,
  connection: { id: string; provider: string },
  domainId: string | null,
) {
  if (!ONE_WEBHOOK_DOMAIN_PER_CONNECTION.has(connection.provider)) return;
  const otherDomain = domainId ? { not: domainId } : undefined;
  // Only a domain in use (or archiving, or being restored) holds it: an
  // archive's setups are kept for restoring, not for receiving.
  const setups = await database.domainProviderSetup.count({
    where: {
      connectionId: connection.id,
      domainId: otherDomain,
      archivedAt: null,
      domain: { lifecycle: { in: NAME_HOLDING } },
    },
  });
  const domains = await database.domain.count({
    where: {
      id: otherDomain,
      lifecycle: { in: NAME_HOLDING },
      OR: [{ receivingConnectionId: connection.id }, { sendingConnectionId: connection.id }],
    },
  });
  if (setups > 0 || domains > 0) {
    throw new DomainControlError("DOMAIN_CONNECTION_IN_USE", 409);
  }
}

/** Adding a domain holds its name while the providers set it up. */
const ADD_DOMAIN_TIMEOUT_MS = 2 * 60 * 1000;

/**
 * Adds a domain that receives through one connection and sends through
 * another (or the same, or none in one direction). Each provider is set up
 * once, with only what the domain asks of it, and every provider-side
 * creation is undone if saving fails.
 *
 * With `providersLater`, the domain is added with no provider at all, and
 * its providers are chosen afterwards (a provider change from none).
 */
export async function createDomainControl(
  ctx: RequestContext,
  input: {
    name: string;
    receiving: DirectionChoice;
    sending: DirectionChoice;
    webhookBaseUrl?: string | null;
    /**
     * The owner chose to start afresh beside an archive of the same name;
     * without it, an archive is offered for restoring instead.
     */
    fresh?: boolean;
    /** No provider yet in either direction; both choices must be none. */
    providersLater?: boolean;
  },
) {
  const name = input.name.trim().toLowerCase();
  if (input.providersLater && (input.receiving || input.sending)) {
    throw new DomainControlError("DOMAIN_PROVIDERS_LATER_CONFLICT", 422);
  }
  if (!input.receiving && !input.sending && !input.providersLater) {
    throw new DomainControlError("DOMAIN_DIRECTION_REQUIRED", 422);
  }
  for (const choice of [input.receiving, input.sending]) {
    if (choice && !isSupportedProvider(choice.provider)) {
      throw new DomainControlError("PROVIDER_UNSUPPORTED", 422);
    }
  }
  // A restore left unfinished for a day gives the name back.
  const stale = await prisma.domain.count({
    where: {
      name,
      lifecycle: "RESTORING",
      restoreStartedAt: { lt: new Date(Date.now() - RESTORE_RESERVATION_MS) },
    },
  });
  if (stale > 0) {
    await prisma.$transaction(async (transaction) => {
      if (await tryLockDomainName(transaction, name)) await releaseStaleRestores(ctx, transaction, name);
    });
  }
  const existing = await prisma.domain.findFirst({
    where: { name, lifecycle: { in: NAME_HOLDING } },
    select: { id: true },
  });
  if (existing) throw new DomainControlError("DOMAIN_ALREADY_EXISTS", 409);
  // An archive of the name is offered for restoring first.
  if (!input.fresh) {
    const archives = await prisma.domain.count({
      where: { name, lifecycle: "ARCHIVED" },
    });
    if (archives > 0) throw new DomainControlError("DOMAIN_ARCHIVE_EXISTS", 409);
  }
  // Cleanup still undoing an old domain's providers would undo the new
  // setup too (Resend would hand back the same provider domain).
  await ensureNameFreeOfCleanup(prisma, name);
  // Nor while a provider call for the name may still land.
  if (providerWorkRunning(ctx, name)) {
    throw new DomainControlError("DOMAIN_CLEANUP_UNFINISHED", 409);
  }

  const pick = async (choice: DirectionChoice) => {
    if (!choice) return null;
    try {
      return await pickConnection(prisma, ctx, choice);
    } catch (error) {
      throw providerError(error);
    }
  };
  const receiving = await pick(input.receiving);
  const sending = await pick(input.sending);
  if (
    receiving &&
    sending &&
    receiving.provider === sending.provider &&
    receiving.id !== sending.id
  ) {
    throw new DomainControlError("DOMAIN_CONNECTIONS_CONFLICT", 409);
  }
  if (receiving && !receiving.capabilities.includes("receiving")) {
    throw new DomainControlError("DOMAIN_CONNECTION_CANNOT_RECEIVE", 422);
  }
  if (sending && !sending.capabilities.includes("sending")) {
    throw new DomainControlError("DOMAIN_CONNECTION_CANNOT_SEND", 422);
  }
  const choices = {
    receivingConnectionId: receiving?.id ?? null,
    sendingConnectionId: sending?.id ?? null,
  };
  const connections = [
    ...new Map(
      [receiving, sending]
        .filter((connection) => connection !== null)
        .map((connection) => [connection.id, connection]),
    ).values(),
  ];

  const setUp: Array<{
    connectionId: string;
    credentialId: string | null;
    provider: string;
    domainSetup: DomainSetupProvider;
    snapshot: ProviderDomainSnapshot;
    created: boolean;
    before: Capabilities | null;
  }> = [];
  const undo = async () => {
    for (const item of setUp) {
      await undoProviderStep(item).catch(() => {
        logPrivateError("domain_create_compensation_failed", {
          provider: item.provider,
        });
      });
    }
  };
  let domainId: string;
  try {
    domainId = await prisma.$transaction(async (transaction) => {
      // One add, restore or cleanup per name at a time, install-wide,
      // held from before the provider is asked until the domain is recorded,
      // so a cleanup of an old domain of the name, through this
      // connection or another to the same account, can't undo what this
      // sets up or adopts meanwhile.
      if (!(await tryLockDomainName(transaction, name))) {
        throw new DomainControlError("DOMAIN_CLEANUP_UNFINISHED", 409);
      }
      await ensureNameFreeOfCleanup(transaction, name);
      try {
        for (const connection of connections) {
          const { domainSetup, credentialId } = await setupProviderWithKey(
            ctx,
            connection.id,
          );
          const result = await setUpAtProvider(
            domainSetup,
            name,
            wanted(choices, connection.id),
          );
          setUp.push({
            connectionId: connection.id,
            credentialId,
            provider: connection.provider,
            domainSetup,
            ...result,
          });
        }
      } catch (error) {
        throw providerError(error);
      }
      const now = new Date();
      // The key each provider was set up with must still be the active one:
      // a rotation in between would leave the domain on the other account.
      for (const item of setUp) {
        await lockConnection(transaction, item.connectionId);
        if (
          (await activeCredentialId(transaction, ctx, item.connectionId)) !==
          item.credentialId
        ) {
          throw new DomainControlError("DOMAIN_CONNECTION_CHANGED", 409);
        }
      }
      const summary = summarizeSetups(
        choices,
        setUp.map((item) => ({
          connectionId: item.connectionId,
          verificationStatus: item.snapshot.verificationStatus,
          sendingEnabled: item.snapshot.sendingEnabled,
          receivingEnabled: item.snapshot.receivingEnabled,
        })),
      );
      const domain = await transaction.domain.create({
        data: {
          name,
          ...choices,
          ...summary,
          verificationCheckedAt: now,
          // Mail the provider took before this domain existed is never its
          // own (an archive's).
          receivingSince: now,
        },
        select: { id: true },
      });
      for (const item of setUp) {
        const setup = await transaction.domainProviderSetup.create({
          data: {
            domainId: domain.id,
            connectionId: item.connectionId,
            provider: item.provider,
            providerDomainId: item.snapshot.id,
            region: item.snapshot.region,
            verificationStatus: item.snapshot.verificationStatus,
            verificationCheckedAt: now,
            sendingEnabled: item.snapshot.sendingEnabled,
            receivingEnabled: item.snapshot.receivingEnabled,
            providerState: {
              ...(item.snapshot.state ?? {}),
              ...ownershipOf(item),
            } as Prisma.InputJsonObject,
          },
          select: { id: true },
        });
        await replaceSetupDnsRecords(transaction, ctx, {
          domainId: domain.id,
          setupId: setup.id,
          records: item.snapshot.records,
          checkedAt: now,
        });
      }
      await supersedeOtherArchives(
        ctx, transaction,
        name,
        domain.id,
        setUp.map((item) => item.provider),
      );
      await appendAuditEvent(transaction, ctx, {
        action: "domain.create",
        targetType: "domain",
        targetId: domain.id,
        safeMetadata: {
          receivingProvider: (receiving?.provider ?? "none") as ProviderName | "none",
          sendingProvider: (sending?.provider ?? "none") as ProviderName | "none",
          verificationStatus: summary.verificationStatus,
          dnsRecordCount: setUp.reduce(
            (total, item) => total + item.snapshot.records.length,
            0,
          ),
          sendingEnabled: summary.sendingEnabled,
          receivingEnabled: summary.receivingEnabled,
        },
      });
      return domain.id;
    }, { maxWait: 10_000, timeout: ADD_DOMAIN_TIMEOUT_MS });
  } catch (error) {
    await undo();
    // Another domain holds the name (it is unique install-wide).
    if (isUniqueViolation(error)) throw new DomainControlError("DOMAIN_ALREADY_EXISTS", 409);
    throw error;
  }

  const webhookBaseUrl =
    input.webhookBaseUrl === undefined
      ? (getWebEnvironment().webhookBaseUrl ?? null)
      : input.webhookBaseUrl;
  // A domain with no provider yet has no notices to set up.
  if (needsNotices(input, webhookBaseUrl)) {
    await configureNeededNotices(ctx, domainId, webhookBaseUrl).catch(
      (error: unknown) => {
        logPrivateError("domain_webhook_configuration_failed", {
          domainId,
          errorCode:
            error instanceof DomainControlError
              ? error.code
              : "DOMAIN_WEBHOOK_CONFIGURATION_FAILED",
        });
      },
    );
  }

  return findDomainView(ctx, domainId);
}

/**
 * A domain whose setup may be worked on: active, or being restored.
 * Its setups include archived ones (kept for restoring), which no operation
 * uses until a restore or provider change takes them up again.
 */
async function domainForOperation(
  ctx: RequestContext,
  domainId: string,
  states: DomainLifecycle[] = CONFIGURABLE,
) {
  const domain = await prisma.domain.findFirst({
    where: { id: domainId, lifecycle: { in: states } },
    select: {
      id: true,
      name: true,
      lifecycle: true,
      receivingConnectionId: true,
      sendingConnectionId: true,
      providerSetups: { select: setupSelect },
    },
  });
  if (!domain) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
  return domain;
}

/** The setups this domain uses now, each with its provider-side id. */
function usedSetups(domain: Awaited<ReturnType<typeof domainForOperation>>) {
  return domain.providerSetups.filter(
    (setup): setup is SetupRecord & { providerDomainId: string } =>
      Boolean(setup.providerDomainId) &&
      !setup.archivedAt &&
      (setup.connectionId === domain.receivingConnectionId ||
        setup.connectionId === domain.sendingConnectionId ||
        isSwitching(setup.providerState)),
  );
}

export async function refreshDomainControl(
  ctx: RequestContext,
  domainId: string,
) {
  const domain = await domainForOperation(ctx, domainId);
  try {
    for (const setup of usedSetups(domain)) {
      const provider = await setupProviderFor(ctx, setup.connectionId);
      const [snapshot, webhook] = await Promise.all([
        provider.getDomain(setup.providerDomainId),
        inspectWebhook(provider, setup.webhookId),
      ]);
      if (snapshot.name !== domain.name.toLowerCase()) {
        throw new DomainControlError("DOMAIN_PROVIDER_NAME_MISMATCH", 409);
      }
      await persistSetupInspection(ctx, {
        context: ctx,
        domainId,
        setup,
        snapshot,
        webhook,
        action: "domain.refresh",
      });
    }
    return findDomainView(ctx, domainId);
  } catch (error) {
    throw providerError(error);
  }
}

export async function verifyDomainControl(
  ctx: RequestContext,
  domainId: string,
) {
  const domain = await domainForOperation(ctx, domainId);
  const release = beginProviderWork(ctx, domain.name);
  try {
    await verifySetups(ctx, domain, "domain.verify");
    return await findDomainView(ctx, domainId);
  } catch (error) {
    throw providerError(error);
  } finally {
    release();
  }
}

async function verifySetups(
  ctx: RequestContext,
  domain: Awaited<ReturnType<typeof domainForOperation>>,
  action: string,
) {
  for (const setup of usedSetups(domain)) {
    const provider = await setupProviderFor(ctx, setup.connectionId);
    await provider.configureDomainCapabilities(
      setup.providerDomainId,
      wantedFor(domain, setup),
    );
    const snapshot = await provider.verifyDomain(setup.providerDomainId);
    const webhook = await inspectWebhook(provider, setup.webhookId);
    // Archived or deleted while this ran: nothing is written, and its
    // cleanup can't run until this ends, so it undoes what this switched
    // on, never a domain added again.
    await persistSetupInspection(ctx, {
      context: ctx,
      domainId: domain.id,
      setup,
      snapshot,
      webhook,
      action,
    });
  }
  // Not verified yet: the worker looks soon and follows it, the provider
  // being asked already.
  const now = new Date();
  const { count } = await prisma.domain.updateMany({
    where: { id: domain.id, lifecycle: "ACTIVE", verified: false },
    data: { dnsCheckStartedAt: now, dnsCheckNextAt: now },
  });
  if (count > 0) {
    await prisma.domainProviderSetup.updateMany({
      where: { domainId: domain.id, archivedAt: null },
      data: { verificationRequestedAt: now },
    });
  }
}

/** Every record the domain's providers ask for, as each provider reports it now. */
/**
 * DNS changes go through the domain's own Cloudflare connection when it has
 * one (its token can edit the zone), else a saved DNS token that covers the
 * domain, else the install's Cloudflare DNS token from the environment.
 */
export async function dnsProviderFor(
  ctx: RequestContext,
  setups: Array<{ provider: string; connectionId: string }>,
  domainName: string,
) {
  const cloudflare = setups.find((setup) => setup.provider === "cloudflare");
  if (!cloudflare) {
    const saved = await savedDnsHosts(ctx);
    const hosts = isCloudflareDnsConfigured() ? [...saved, cloudflareDnsProvider()] : saved;
    return (await hostCovering(hosts, domainName)) ?? cloudflareDnsProvider();
  }
  const credential = parseCloudflareCredential(
    await readConnectionSecretForOperator(ctx, cloudflare.connectionId),
  );
  return new CloudflareDnsProvider(credential.apiToken, credential.accountId);
}

export async function isCloudflareDnsAvailable(ctx: RequestContext, domainId: string) {
  if (isCloudflareDnsConfigured()) return true;
  return (
    (await prisma.domainProviderSetup.count({
      where: { domainId, provider: "cloudflare", connection: { status: "ACTIVE" } },
    })) > 0
  );
}

/**
 * The DMARC record "Update DNS" adds or raises: receivers send failing
 * mail to spam, or refuse it outright for a domain that never sends.
 */
function dmarcRecord(domain: { name: string; sendingConnectionId: string | null }): ProviderDnsRecord {
  return {
    record: "DMARC",
    name: `_dmarc.${domain.name.toLowerCase()}`,
    type: "TXT",
    value: domain.sendingConnectionId ? SUGGESTED_DMARC : SUGGESTED_DMARC_NO_SENDING,
    ttl: null,
    priority: null,
    status: "UNKNOWN",
  };
}

async function cloudflareDnsContext(ctx: RequestContext, domainId: string) {
  const domain = await domainForOperation(ctx, domainId);
  const records: ProviderDnsRecord[] = [];
  try {
    for (const setup of usedSetups(domain)) {
      const provider = await setupProviderFor(ctx, setup.connectionId);
      const snapshot = await provider.getDomain(setup.providerDomainId);
      if (snapshot.name !== domain.name.toLowerCase()) {
        throw new DomainControlError("DOMAIN_PROVIDER_NAME_MISMATCH", 409);
      }
      records.push(...snapshot.records);
    }
  } catch (error) {
    throw providerError(error);
  }
  // DMARC comes with the providers' records, once the domain uses one. A
  // provider that asks for its own DMARC record (Cloudflare's sending) checks
  // for that exact value, so its record is the one written.
  const providerDmarc = records.some((record) => record.type === "TXT" && isDmarcValue(record.value));
  if (usedSetups(domain).length > 0 && !providerDmarc) records.push(dmarcRecord(domain));
  return {
    domain,
    records,
    dnsProvider: await dnsProviderFor(ctx, usedSetups(domain), domain.name),
  };
}

/** A minute is enough for Cloudflare's nameservers to serve what was just written. */
const AUTH_RECHECK_MS = 60_000;

/**
 * Deliverability's SPF/DKIM/DMARC check, right after DNS changed, asking
 * the zone's own nameservers: the install's resolver can keep the old
 * records for minutes. Checked again a minute later, the same way, in case
 * the nameservers hadn't caught up. Never fails the update.
 */
async function checkAuthenticationAfterDns(ctx: RequestContext, domainId: string, zone: string) {
  try {
    await checkDomainAuthentication(ctx, domainId, zoneDns(zone));
  } catch (error) {
    // Not active (a restore not finished): the check waits for it.
    if (error instanceof DomainAuthenticationError) return;
    logPrivateError("domain_auth_check_after_dns_failed", { domainId, errorName: error instanceof Error ? error.name : "unknown" });
  }
  const now = new Date();
  await enqueueJob(prisma, ctx, {
    queue: "maintenance",
    type: "domains.check_authentication",
    payload: { domainId, zone },
    idempotencyKey: `domain-auth-after-dns:${domainId}:${now.getTime()}`,
    runAt: new Date(now.getTime() + AUTH_RECHECK_MS),
  }).catch((error: unknown) => {
    logPrivateError("domain_auth_recheck_not_queued", { domainId, errorName: error instanceof Error ? error.name : "unknown" });
  });
}

export async function previewCloudflareDnsControl(
  ctx: RequestContext,
  domainId: string,
) {
  const operation = await cloudflareDnsContext(ctx, domainId);
  try {
    return await operation.dnsProvider.preview(
      operation.domain.name,
      operation.records,
    );
  } catch (error) {
    throw dnsProviderError(error);
  }
}

async function appendCloudflareDnsAudit(ctx: RequestContext, input: {
  context: RequestContext;
  domainId: string;
  action: string;
  result?: "SUCCEEDED" | "FAILED";
  plan: DnsReconciliationPlan;
  reasonCode?: string;
}) {
  await prisma.$transaction(async (transaction) => {
    await appendAuditEvent(transaction, ctx, {
      ...input.context,
      action: input.action,
      targetType: "domain",
      targetId: input.domainId,
      result: input.result,
      reasonCode: input.reasonCode,
      safeMetadata: {
        domainId: input.domainId,
        dnsProvider: "cloudflare",
        dnsZone: input.plan.zoneName,
        ...dnsPlanCounts(input.plan),
      },
    });
  });
}

/**
 * Keeps what Fix DNS did to one record, as soon as it is done, so cleanup
 * can undo exactly that. A record already right is kept as adopted
 * once, unless batmail's own earlier write is still on record for it.
 */
async function rememberDnsChange(ctx: RequestContext, domainId: string, change: DnsRecordChange) {
  if (change.action === "ADOPTED") {
    const known = await prisma.dnsRecordChange.count({
      where: { domainId, zoneId: change.zoneId, recordId: change.recordId, undoneAt: null },
    });
    if (known > 0) return;
  }
  await prisma.dnsRecordChange.create({
    data: {
      domainId,
      zoneId: change.zoneId,
      recordId: change.recordId,
      action: change.action,
      type: change.type,
      name: change.name,
      contentBefore: change.contentBefore,
      priorityBefore: change.priorityBefore,
      contentSet: change.contentSet,
      prioritySet: change.prioritySet,
    },
  });
}

export async function configureCloudflareDnsControl(
  ctx: RequestContext,
  domainId: string,
) {
  const operation = await cloudflareDnsContext(ctx, domainId);
  let preview: DnsReconciliationPlan;
  try {
    preview = await operation.dnsProvider.preview(
      operation.domain.name,
      operation.records,
    );
  } catch (error) {
    throw dnsProviderError(error);
  }
  if (preview.records.some((record) => record.action === "CONFLICT")) {
    throw new DomainControlError("DNS_RECORD_CONFLICT", 409);
  }
  await appendCloudflareDnsAudit(ctx, {
    context: ctx,
    domainId,
    action: "domain.dns.cloudflare.configure_requested",
    plan: preview,
  });

  let applied: DnsReconciliationPlan;
  try {
    applied = await operation.dnsProvider.reconcile(
      operation.domain.name,
      operation.records,
      (change) => rememberDnsChange(ctx, domainId, change),
    );
  } catch (error) {
    const mapped = dnsProviderError(error);
    await appendCloudflareDnsAudit(ctx, {
      context: ctx,
      domainId,
      action: "domain.dns.cloudflare.configure",
      result: "FAILED",
      reasonCode: mapped.code,
      plan: preview,
    }).catch(() => {});
    throw mapped;
  }
  await appendCloudflareDnsAudit(ctx, {
    context: ctx,
    domainId,
    action: "domain.dns.cloudflare.configure",
    plan: applied,
  });

  await checkAuthenticationAfterDns(ctx, domainId, applied.zoneName);

  let verificationRequested = false;
  try {
    await verifySetups(ctx, operation.domain, "domain.verify.after_dns");
    verificationRequested = true;
  } catch (error) {
    logPrivateError("domain_verify_after_dns_failed", {
      domainId,
      errorCode:
        error instanceof MailProviderError
          ? error.code
          : "DOMAIN_VERIFY_AFTER_DNS_FAILED",
    });
  }

  return {
    plan: applied,
    verificationRequested,
    domain: await findDomainView(ctx, domainId),
  };
}

async function recordWebhookFailure(
  ctx: RequestContext,
  domainId: string,
  setup: { id: string; provider: string },
) {
  await prisma.$transaction(async (transaction) => {
    await transaction.domainProviderSetup.updateMany({
      where: { id: setup.id },
      data: { webhookStatus: "ERROR", webhookCheckedAt: new Date() },
    });
    await appendAuditEvent(transaction, ctx, {
      action: "domain.webhook.configure",
      targetType: "domain",
      targetId: domainId,
      result: "FAILED",
      reasonCode: "PROVIDER_OPERATION_FAILED",
      safeMetadata: {
        domainId,
        provider: setup.provider as ProviderName,
        webhookStatus: "ERROR",
      },
    });
  });
}

/** The public path a provider signs its events to, per domain. */
export function webhookEndpointFor(
  baseUrl: string,
  provider: string,
  domainId: string,
) {
  return `${baseUrl.replace(/\/+$/, "")}/api/webhooks/${provider}/${domainId}`;
}

/** Whether setting these providers up makes a webhook or a notice queue. */
function needsNotices(
  input: { receiving?: { provider: string } | null; sending?: { provider: string } | null },
  webhookBaseUrl: string | null,
) {
  return [input.receiving, input.sending].some(
    (choice) =>
      choice && (usesNoticeQueue(choice.provider) || (webhookBaseUrl !== null && !fetchesMail(choice.provider))),
  );
}

/**
 * Registers (or repairs) the signed webhook of every setup the domain uses,
 * because the owner asked for it.
 */
export async function configureDomainWebhookControl(
  ctx: RequestContext,
  domainId: string,
  /** null: only set up notice queues (no public address yet). */
  webhookBaseUrl?: string | null,
) {
  return configureNotices(ctx, domainId, webhookBaseUrl, { skipFetched: false });
}

/**
 * The same, as part of setting a domain up or moving the webhook address: no
 * webhook is made where mail is fetched instead, but one already there is
 * kept right.
 */
export async function configureNeededNotices(ctx: RequestContext, domainId: string, webhookBaseUrl: string | null) {
  return configureNotices(ctx, domainId, webhookBaseUrl, { skipFetched: true });
}

async function configureNotices(
  ctx: RequestContext,
  domainId: string,
  webhookBaseUrl: string | null | undefined,
  options: { skipFetched: boolean },
) {
  const domain = await domainForOperation(ctx, domainId);
  const baseUrl =
    webhookBaseUrl === null ? null : (webhookBaseUrl ?? getWebEnvironment().webhookBaseUrl ?? null);
  const setups = usedSetups(domain).filter(
    (setup) => !options.skipFetched || !fetchesMail(setup.provider) || setup.webhookId !== null,
  );
  // A notice queue (SES) needs no public address; a webhook does.
  const needsBase = setups.filter((setup) => !usesNoticeQueue(setup.provider));
  if (!baseUrl && needsBase.length > 0 && (webhookBaseUrl !== null || needsBase.length === setups.length)) {
    throw new DomainControlError("WEBHOOK_BASE_URL_MISSING", 409);
  }
  for (const setup of setups) {
    if (usesNoticeQueue(setup.provider)) {
      await configureSetupWebhook(ctx, domain.id, setup, null);
    } else if (baseUrl) {
      if (!setup.webhookId) {
        await ensureConnectionFree(prisma, ctx, { id: setup.connectionId, provider: setup.provider }, domain.id);
      }
      await configureSetupWebhook(ctx, domain.id, setup, baseUrl);
    }
  }
  return findDomainView(ctx, domain.id);
}

async function configureSetupWebhook(
  ctx: RequestContext,
  domainId: string,
  setup: SetupRecord,
  baseUrl: string | null,
) {
  const endpoint = baseUrl ? webhookEndpointFor(baseUrl, setup.provider, domainId) : "";
  let configuredProvider: DomainSetupProvider | null = null;
  let configuredWebhook: ProviderWebhookSnapshot | null = null;
  let createdWebhookThisAttempt = false;

  try {
    const vaultProvider = getVaultProvider();
    const provider = await setupProviderFor(ctx, setup.connectionId);
    const recoveredWebhook =
      setup.webhookId || !endpoint ? null : await provider.findWebhookByEndpoint(endpoint);
    createdWebhookThisAttempt = !setup.webhookId && !recoveredWebhook;
    configuredProvider = provider;
    // The adapter picks the events it needs.
    const webhook = await provider.configureWebhook({
      providerWebhookId: setup.webhookId ?? recoveredWebhook?.id,
      providerDomainId: setup.providerDomainId!,
      endpoint,
      idempotencyKey: `batmail-webhook-${domainId}`,
    });
    configuredWebhook = webhook;
    const now = new Date();
    await prisma.$transaction(async (transaction) => {
      // A webhook made for a domain removed meanwhile is undone below.
      await lockLiveDomain(transaction, ctx, domainId);
      const current = await transaction.domainProviderSetup.findFirstOrThrow({
        where: { id: setup.id },
        select: { webhookId: true, webhookSecretVaultItemId: true },
      });
      if (!webhook.signingSecret && !current.webhookSecretVaultItemId && !usesNoticeQueue(setup.provider)) {
        throw new DomainControlError("DOMAIN_WEBHOOK_SECRET_MISSING", 502);
      }
      // A provider that returns a secret is the source of truth: keep it
      // whenever it differs from the stored one (Cloudflare makes a fresh one
      // on every repair; Resend returns the same one).
      const storedSecret =
        webhook.signingSecret && current.webhookSecretVaultItemId
          ? await resolveSetupWebhookSecret(
              ctx, {
                provider: setup.provider,
                webhookSecretVaultItemId: current.webhookSecretVaultItemId,
              },
              transaction,
            )
          : null;
      const needsStoredSecret = Boolean(
        webhook.signingSecret &&
          (!current.webhookSecretVaultItemId ||
            current.webhookId !== webhook.id ||
            storedSecret !== webhook.signingSecret),
      );
      let secretVaultItemId: string | undefined;
      if (webhook.signingSecret && needsStoredSecret) {
        secretVaultItemId = await createVaultItem(
          transaction,
          ctx, {
            purpose: webhookSecretPurposeFor(setup.provider),
            plaintext: webhook.signingSecret,
          },
          vaultProvider,
        );
      }
      await transaction.domainProviderSetup.update({
        where: { id: setup.id },
        data: {
          webhookId: webhook.id,
          ...(secretVaultItemId ? { webhookSecretVaultItemId: secretVaultItemId } : {}),
          webhookStatus: webhook.status,
          webhookEndpoint: webhook.endpoint,
          webhookEvents: webhook.events,
          webhookCheckedAt: now,
        },
      });
      if (secretVaultItemId && current.webhookSecretVaultItemId) {
        await deleteVaultItem(transaction, ctx, {
          id: current.webhookSecretVaultItemId,
        });
      }
      await appendAuditEvent(transaction, ctx, {
        action: "domain.webhook.configure",
        targetType: "domain",
        targetId: domainId,
        safeMetadata: {
          domainId,
          provider: setup.provider as ProviderName,
          webhookRegistered: true,
          webhookSecretStored: !usesNoticeQueue(setup.provider),
          webhookStatus: webhook.status,
        },
      });
    });
  } catch (error) {
    if (createdWebhookThisAttempt && configuredProvider && configuredWebhook) {
      await configuredProvider.removeWebhook(configuredWebhook.id).catch(() => {
        logPrivateError("domain_webhook_compensation_failed", {
          domainId,
          provider: setup.provider,
        });
      });
    }
    await recordWebhookFailure(ctx, domainId, setup).catch(() => {});
    throw providerError(error);
  }
}

export async function recordValidDomainWebhook(
  ctx: RequestContext,
  setupId: string,
) {
  await prisma.domainProviderSetup.updateMany({
    where: { id: setupId },
    data: { webhookStatus: "ENABLED", webhookLastValidAt: new Date() },
  });
}

/**
 * Moves an existing domain to other providers in either direction.
 * The new providers are set up first, then the domain points
 * at them in one transaction. Nothing an existing provider does for the
 * domain is turned off here: the old receiving provider keeps taking mail,
 * and the old sending provider keeps the sends already frozen with it, until
 * the owner finishes the switch.
 */
export async function changeDomainProviders(
  ctx: RequestContext,
  domainId: string,
  input: ProviderChangeInput,
) {
  // Counted as running until done, so a removal meanwhile can't finish
  // while this may still change the provider.
  const { name } = await domainForOperation(ctx, domainId, ["ACTIVE"]);
  const release = beginProviderWork(ctx, name);
  try {
    return await changeProvidersNow(ctx, domainId, input, "change");
  } finally {
    release();
  }
}

/**
 * Sets up the providers of a domain being restored: what it had at a
 * chosen provider is checked again and reused, what is missing there is
 * made again, and a provider it didn't use before goes through the same
 * setup as adding. Each webhook is made afresh with a new signing secret,
 * so nothing signed before the restore is accepted after it.
 */
export async function restoreDomainProviders(
  ctx: RequestContext,
  domainId: string,
  input: ProviderChangeInput,
) {
  const { name } = await domainForOperation(ctx, domainId, ["RESTORING"]);
  const release = beginProviderWork(ctx, name);
  try {
    return await changeProvidersNow(ctx, domainId, input, "restore");
  } finally {
    release();
  }
}

type ProviderChangeInput = {
  receiving: DirectionChoice;
  sending: DirectionChoice;
  webhookBaseUrl?: string | null;
};

async function changeProvidersNow(
  ctx: RequestContext,
  domainId: string,
  input: ProviderChangeInput,
  mode: "change" | "restore",
) {
  const states: DomainLifecycle[] = mode === "restore" ? ["RESTORING"] : ["ACTIVE"];
  const domain = await domainForOperation(ctx, domainId, states);
  if (!input.receiving && !input.sending) {
    throw new DomainControlError("DOMAIN_DIRECTION_REQUIRED", 422);
  }
  for (const choice of [input.receiving, input.sending]) {
    if (choice && !isSupportedProvider(choice.provider)) {
      throw new DomainControlError("PROVIDER_UNSUPPORTED", 422);
    }
  }
  const pick = async (choice: DirectionChoice) => {
    if (!choice) return null;
    try {
      return await pickConnection(prisma, ctx, choice);
    } catch (error) {
      throw providerError(error);
    }
  };
  const receiving = await pick(input.receiving);
  const sending = await pick(input.sending);
  if (receiving && sending && receiving.provider === sending.provider && receiving.id !== sending.id) {
    throw new DomainControlError("DOMAIN_CONNECTIONS_CONFLICT", 409);
  }
  if (receiving && !receiving.capabilities.includes("receiving")) {
    throw new DomainControlError("DOMAIN_CONNECTION_CANNOT_RECEIVE", 422);
  }
  if (sending && !sending.capabilities.includes("sending")) {
    throw new DomainControlError("DOMAIN_CONNECTION_CANNOT_SEND", 422);
  }
  const next = {
    receivingConnectionId: receiving?.id ?? null,
    sendingConnectionId: sending?.id ?? null,
  };
  if (
    mode === "change" &&
    next.receivingConnectionId === domain.receivingConnectionId &&
    next.sendingConnectionId === domain.sendingConnectionId
  ) {
    return findDomainView(ctx, domainId);
  }
  if (domain.providerSetups.some((setup) => isSwitching(setup.providerState))) {
    throw new DomainControlError("DOMAIN_SWITCH_UNFINISHED", 409);
  }
  // One setup per provider: moving to another account of the same provider
  // would need two at once. An archived setup of that provider (kept from
  // before an archive) gives way: its row goes, while what it made at the
  // provider stays there, as archiving left it.
  const dropSetups: SetupRecord[] = [];
  for (const connection of [receiving, sending]) {
    const existing = domain.providerSetups.find(
      (setup) => connection && setup.provider === connection.provider,
    );
    if (connection && existing && existing.connectionId !== connection.id) {
      if (!existing.archivedAt) throw new DomainControlError("DOMAIN_SAME_PROVIDER_OTHER_CONNECTION", 409);
      if (!dropSetups.includes(existing)) dropSetups.push(existing);
    }
  }
  // What each old connection keeps doing until the switch is finished.
  const keepReceivingAt =
    domain.receivingConnectionId && domain.receivingConnectionId !== next.receivingConnectionId
      ? domain.receivingConnectionId
      : null;
  const keepSendingAt =
    domain.sendingConnectionId && domain.sendingConnectionId !== next.sendingConnectionId
      ? domain.sendingConnectionId
      : null;
  const switchId = crypto.randomUUID();
  const keepFlags = (connectionId: string) => {
    const flags = {
      ...(connectionId === keepReceivingAt ? { keepReceiving: true } : {}),
      ...(connectionId === keepSendingAt ? { keepSending: true } : {}),
    };
    return Object.keys(flags).length > 0 ? { ...flags, switchId } : flags;
  };
  // Only ever adds to what an existing setup already does.
  const want = (connectionId: string) => {
    const existing = domain.providerSetups.find((setup) => setup.connectionId === connectionId);
    return {
      receivingEnabled:
        next.receivingConnectionId === connectionId || Boolean(existing?.receivingEnabled),
      sendingEnabled: next.sendingConnectionId === connectionId || Boolean(existing?.sendingEnabled),
    };
  };

  const connections = [
    ...new Map(
      [receiving, sending]
        .filter((connection) => connection !== null)
        .map((connection) => [connection.id, connection]),
    ).values(),
  ];
  const setUp: Array<{
    connectionId: string;
    credentialId: string | null;
    provider: string;
    existingSetupId: string | null;
    domainSetup: DomainSetupProvider;
    snapshot: ProviderDomainSnapshot;
    created: boolean;
    before: Capabilities | null;
    /** A setup the domain already had keeps what it recorded. */
    keepsOwnership?: boolean;
  }> = [];
  const undo = async () => {
    for (const item of setUp) await undoProviderStep(item).catch(() => {});
  };
  try {
    for (const connection of connections) {
      const existing = domain.providerSetups.find((setup) => setup.connectionId === connection.id);
      const { domainSetup, credentialId } = await setupProviderWithKey(ctx, connection.id);
      // An archived setup's domain may be gone at the provider (removed
      // there, or by cleanup): then it is set up again.
      const current =
        existing?.providerDomainId && existing.archivedAt
          ? await domainSetup.getDomain(existing.providerDomainId).catch(() => null)
          : existing?.providerDomainId
            ? await domainSetup.getDomain(existing.providerDomainId)
            : null;
      if (existing?.providerDomainId && current) {
        const snapshot = await domainSetup.configureDomainCapabilities(
          existing.providerDomainId,
          want(connection.id),
        );
        setUp.push({
          connectionId: connection.id,
          credentialId,
          provider: connection.provider,
          existingSetupId: existing.id,
          domainSetup,
          snapshot,
          created: false,
          before: { sendingEnabled: current.sendingEnabled, receivingEnabled: current.receivingEnabled },
          keepsOwnership: true,
        });
      } else {
        const result = await setUpAtProvider(domainSetup, domain.name, want(connection.id));
        setUp.push({ connectionId: connection.id, credentialId, provider: connection.provider, existingSetupId: existing?.id ?? null, domainSetup, ...result });
      }
    }
  } catch (error) {
    await undo();
    throw providerError(error);
  }

  const now = new Date();
  const involved = [
    ...new Set([...setUp.map((item) => item.connectionId), keepReceivingAt, keepSendingAt].filter(
      (id): id is string => Boolean(id),
    )),
  ].sort();
  try {
    await prisma.$transaction(async (transaction) => {
      // One switch at a time on a domain, decided on what is committed now;
      // never onto a domain archived or deleted meanwhile.
      await lockLiveDomain(transaction, ctx, domainId, states);
      const current = await transaction.domainProviderSetup.findMany({
        where: { domainId },
        select: { providerState: true },
      });
      if (current.some((setup) => isSwitching(setup.providerState))) {
        throw new DomainControlError("DOMAIN_SWITCH_UNFINISHED", 409);
      }
      // Serialized with key rotation, with removing these connections and
      // with sends being reserved through them.
      for (const connectionId of involved) await lockConnection(transaction, connectionId);
      for (const item of setUp) {
        if ((await activeCredentialId(transaction, ctx, item.connectionId)) !== item.credentialId) {
          throw new DomainControlError("DOMAIN_CONNECTION_CHANGED", 409);
        }
      }
      for (const connectionId of [keepReceivingAt, keepSendingAt]) {
        if (!connectionId) continue;
        const live = await transaction.providerConnection.count({
          where: { id: connectionId, status: "ACTIVE" },
        });
        if (live === 0) throw new DomainControlError("DOMAIN_CONNECTION_NOT_FOUND", 404);
      }
      await transaction.domain.update({
        where: { id: domainId },
        // Other records to add: the owner says when they are.
        data: { ...next, dnsCheckStartedAt: null, dnsCheckedAt: null, dnsCheckNextAt: null },
      });
      for (const old of dropSetups) {
        await transaction.domainProviderSetup.deleteMany({
          where: { id: old.id, domainId, archivedAt: { not: null } },
        });
        if (old.webhookSecretVaultItemId) {
          await transaction.vaultItem.deleteMany({
            where: { id: old.webhookSecretVaultItemId },
          });
        }
      }
      for (const item of setUp) {
        const data = {
          // Taken up again: no longer an archived setup.
          archivedAt: null,
          providerDomainId: item.snapshot.id,
          region: item.snapshot.region,
          verificationStatus: item.snapshot.verificationStatus,
          verificationCheckedAt: now,
          sendingEnabled: item.snapshot.sendingEnabled,
          receivingEnabled: item.snapshot.receivingEnabled,
        };
        const setup = item.existingSetupId
          ? await transaction.domainProviderSetup.update({
              where: { id: item.existingSetupId },
              data,
              select: { id: true },
            })
          : await transaction.domainProviderSetup.create({
              data: {
                ...data,
                domainId,
                connectionId: item.connectionId,
                provider: item.provider,
              },
              select: { id: true },
            });
        // A setup made again (its old domain gone at the provider) records
        // only what is true now: never an old "created here".
        if (item.existingSetupId && !item.keepsOwnership) {
          await dropSetupState(transaction, ctx, setup.id, ["createdHere", "adoptedWith"]);
        }
        await mergeSetupState(transaction, ctx, setup.id, {
          ...providerPart(item.snapshot.state),
          ...keepFlags(item.connectionId),
          ...(item.keepsOwnership ? {} : ownershipOf(item)),
        });
        await replaceSetupDnsRecords(transaction, ctx, {
          domainId,
          setupId: setup.id,
          records: item.snapshot.records,
          checkedAt: now,
        });
      }
      await supersedeOtherArchives(
        ctx, transaction,
        domain.name,
        domainId,
        setUp.map((item) => item.provider),
      );
      // Old setups that aren't part of the new set keep their work too.
      for (const old of domain.providerSetups) {
        if (dropSetups.includes(old)) continue;
        if (setUp.some((item) => item.connectionId === old.connectionId)) continue;
        const flags = keepFlags(old.connectionId);
        if (Object.keys(flags).length === 0) continue;
        await mergeSetupState(transaction, ctx, old.id, flags);
      }
      await pruneRetiredRecords(transaction, ctx, domainId);
      await refreshDomainSummary(transaction, ctx, domainId, now);
      await appendAuditEvent(transaction, ctx, {
        action: mode === "restore" ? "domain.restore.providers" : "domain.providers.change",
        targetType: "domain",
        targetId: domainId,
        safeMetadata: {
          domainId,
          receivingProvider: (receiving?.provider ?? "none") as ProviderName | "none",
          sendingProvider: (sending?.provider ?? "none") as ProviderName | "none",
        },
        recovery: { reversible: true },
      });
    });
  } catch (error) {
    await undo();
    throw error instanceof DomainControlError ? error : providerError(error);
  }

  const webhookBaseUrl =
    input.webhookBaseUrl === undefined ? (getWebEnvironment().webhookBaseUrl ?? null) : input.webhookBaseUrl;
  if (mode === "restore") await forgetWebhooksForRestore(ctx, domainId);
  if (needsNotices(input, webhookBaseUrl)) {
    await configureNeededNotices(ctx, domainId, webhookBaseUrl).catch((error: unknown) => {
      logPrivateError("domain_webhook_configuration_failed", {
        domainId,
        errorCode: error instanceof DomainControlError ? error.code : "DOMAIN_WEBHOOK_CONFIGURATION_FAILED",
      });
    });
  }
  return findDomainView(ctx, domainId);
}

/**
 * Before a restored domain's webhooks are made again: each one it had is
 * deleted at the provider (best effort: one already gone is fine) and its
 * stored secret forgotten, so the next configure makes a new webhook with a
 * new secret. Delayed deliveries of the old one stop with it (Resend stops
 * retrying a deleted endpoint) or fail its signature check.
 */
async function forgetWebhooksForRestore(ctx: RequestContext, domainId: string) {
  const setups = await prisma.domainProviderSetup.findMany({
    where: { domainId, archivedAt: null, webhookId: { not: null } },
    select: { id: true, connectionId: true, provider: true, webhookId: true, webhookSecretVaultItemId: true },
  });
  for (const setup of setups) {
    if (usesNoticeQueue(setup.provider)) continue;
    try {
      const provider = await setupProviderFor(ctx, setup.connectionId);
      await provider.removeWebhook(setup.webhookId!);
    } catch (error) {
      logPrivateError("domain_restore_webhook_remove_failed", {
        domainId,
        provider: setup.provider,
        errorCode: error instanceof MailProviderError ? error.code : "DOMAIN_WEBHOOK_REMOVE_FAILED",
      });
    }
    await prisma.$transaction(async (transaction) => {
      await lockLiveDomain(transaction, ctx, domainId, ["RESTORING"]);
      await transaction.domainProviderSetup.update({
        where: { id: setup.id },
        data: { webhookId: null, webhookSecretVaultItemId: null, webhookStatus: "MISSING", webhookLastValidAt: null },
      });
      if (setup.webhookSecretVaultItemId) {
        await transaction.vaultItem.deleteMany({
          where: { id: setup.webhookSecretVaultItemId },
        });
      }
    });
  }
}

export function recordKey(record: { type: string; name: string; value: string; priority: number | null }) {
  return `${record.type}|${record.name.toLowerCase()}|${record.value.toLowerCase()}|${record.priority ?? ""}`;
}

/**
 * Ends a switch once DNS points at the new providers: each old provider
 * stops what the domain no longer asks of it. It waits while sends frozen
 * with the old sender are still going out. Catch-up keeps reading an old
 * receiver for two weeks, and the records the old providers no longer need
 * are kept, record by record, for the owner to remove.
 */
export async function finishProviderSwitch(
  ctx: RequestContext,
  domainId: string,
  /** The switch the owner confirmed: a newer one is never finished by it. */
  switchId: string,
) {
  await domainForOperation(ctx, domainId);
  const touched = new Set<string>();
  try {
    // One transaction holds the domain's switch lock from the decision,
    // through every provider change, to the commit. The lock lives
    // exactly as long as this request's database session: nothing takes it
    // over on a timer, and if the process dies it is released with it.
    await prisma.$transaction(
      async (transaction) => {
        const [{ locked }] = await transaction.$queryRaw<Array<{ locked: boolean }>>`
          SELECT pg_try_advisory_xact_lock(
            hashtextextended(${`domain-switch:${domainId}`}, 0)
          ) AS locked
        `;
        if (!locked) throw new DomainControlError("DOMAIN_SWITCH_BUSY", 409);
        const current = await transaction.domain.findFirst({
          where: { id: domainId, lifecycle: "ACTIVE" },
          select: {
            id: true,
            receivingConnectionId: true,
            sendingConnectionId: true,
            providerSetups: {
              select: { id: true, connectionId: true, provider: true, providerDomainId: true, providerState: true },
            },
          },
        });
        // Removed meanwhile: nothing to finish.
        if (!current) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
        const old = current.providerSetups.filter((setup) => isSwitching(setup.providerState));
        if (old.length === 0) throw new DomainControlError("DOMAIN_SWITCH_NOT_STARTED", 409);
        if (currentSwitchId(domainId, current.providerSetups) !== switchId) {
          throw new DomainControlError("DOMAIN_SWITCH_CHANGED", 409);
        }
        // Reservations through the old sender wait; none may still be open.
        for (const connectionId of [...new Set(old.map((setup) => setup.connectionId))].sort()) {
          await lockConnection(transaction, connectionId);
        }
        for (const setup of old) {
          if (!ownState(setup.providerState).keepSending) continue;
          const inFlight = await transaction.deliveryAttempt.count({
            where: {
              connectionId: setup.connectionId,
              status: { in: ["QUEUED", "SENDING"] },
              message: { sendingAccount: { domainId } },
            },
          });
          if (inFlight > 0) throw new DomainControlError("DOMAIN_SENDS_IN_FLIGHT", 409);
        }
        const before = await transaction.domainDnsRecord.findMany({
          where: { domainId, setupId: { in: old.map((setup) => setup.id) } },
          select: { setupId: true, type: true, name: true, value: true, priority: true },
        });

        const after = new Map<string, ProviderDomainSnapshot>();
        for (const setup of old) {
          if (!setup.providerDomainId) continue;
          const provider = await setupProviderFor(ctx, setup.connectionId);
          touched.add(setup.id);
          after.set(
            setup.id,
            await provider
              .configureDomainCapabilities(setup.providerDomainId, wanted(current, setup.connectionId))
              .catch((error: unknown) => {
                throw providerError(error);
              }),
          );
        }

        const now = new Date();
        const drainUntil = new Date(now.getTime() + DRAIN_DAYS * 24 * 60 * 60 * 1000).toISOString();
        for (const setup of old) {
          const own = ownState(setup.providerState);
          const snapshot = after.get(setup.id);
          const kept = new Set((snapshot?.records ?? []).map((record) => recordKey(record)));
          const superseded = before
            .filter((record) => record.setupId === setup.id)
            .map((record) => ({ type: record.type, name: record.name, value: record.value, priority: record.priority }))
            .filter((record) => !kept.has(recordKey(record)));
          const retired = [
            ...new Map(
              [...(own.retiredRecords ?? []), ...superseded].map((record) => [recordKey(record), record]),
            ).values(),
          ];
          await transaction.domainProviderSetup.update({
            where: { id: setup.id },
            data: snapshot
              ? { receivingEnabled: snapshot.receivingEnabled, sendingEnabled: snapshot.sendingEnabled }
              : { receivingEnabled: false },
          });
          await dropSetupState(transaction, ctx, setup.id, [
            "keepReceiving",
            "keepSending",
            "switchId",
            "finishing",
          ]);
          await mergeSetupState(transaction, ctx, setup.id, {
            ...providerPart(snapshot?.state),
            // An old receiver drains late mail; an old sender's delivery
            // events of sends already made still arrive.
            ...(own.keepReceiving || own.keepSending ? { drainUntil } : {}),
            ...(retired.length > 0 ? { retiredRecords: retired } : {}),
          });
          if (snapshot) {
            await replaceSetupDnsRecords(transaction, ctx, {
              domainId,
              setupId: setup.id,
              records: snapshot.records,
              checkedAt: now,
            });
          }
        }
        await pruneRetiredRecords(transaction, ctx, domainId);
        await refreshDomainSummary(transaction, ctx, domainId, now);
        await appendAuditEvent(transaction, ctx, {
          action: "domain.providers.finish_switch",
          targetType: "domain",
          targetId: domainId,
          safeMetadata: { domainId, requestedCount: old.length },
          recovery: { reversible: false },
        });
      },
      { maxWait: 10_000, timeout: FINISH_TIMEOUT_MS },
    );
  } catch (error) {
    // Nothing committed: put every provider already changed back to what
    // the database says it serves now.
    if (touched.size > 0) await restoreCommittedCapabilities(ctx, domainId, [...touched]);
    throw error instanceof DomainControlError ? error : providerError(error);
  }
  return findDomainView(ctx, domainId);
}

/**
 * After a Finish that changed providers but didn't commit: each touched
 * setup is set back, under the domain lock, to the capabilities committed
 * for it, whatever happened meanwhile.
 */
async function restoreCommittedCapabilities(ctx: RequestContext, domainId: string, setupIds: string[]) {
  try {
    await prisma.$transaction(
      async (transaction) => {
        await lockDomainSwitch(transaction, ctx, domainId);
        const setups = await transaction.domainProviderSetup.findMany({
          where: { domainId, id: { in: setupIds } },
          select: { connectionId: true, providerDomainId: true, receivingEnabled: true, sendingEnabled: true },
        });
        for (const setup of setups) {
          if (!setup.providerDomainId) continue;
          const provider = await setupProviderFor(ctx, setup.connectionId);
          await provider.configureDomainCapabilities(setup.providerDomainId, {
            receivingEnabled: setup.receivingEnabled,
            sendingEnabled: setup.sendingEnabled,
          });
        }
      },
      { maxWait: 10_000, timeout: FINISH_TIMEOUT_MS },
    );
  } catch (error) {
    logPrivateError("domain_switch_restore_failed", {
      domainId,
      errorCode: error instanceof MailProviderError ? error.code : "DOMAIN_SWITCH_RESTORE_FAILED",
    });
  }
}

/** The owner removed the records a switch made unnecessary. */
export async function clearRetiredRecords(
  ctx: RequestContext,
  domainId: string,
  /** The records the owner saw and confirmed removed; nothing else. */
  confirmed: RetiredRecord[],
) {
  await domainForOperation(ctx, domainId);
  const removed = new Set(confirmed.map((record) => recordKey(record)));
  await prisma.$transaction(async (transaction) => {
    // Under the domain lock, on the lists as committed now: records a
    // switch added meanwhile stay listed, and every other key stays.
    await lockLiveDomain(transaction, ctx, domainId);
    const setups = await transaction.domainProviderSetup.findMany({
      where: { domainId },
      select: { id: true, providerState: true },
    });
    for (const setup of setups) {
      const retired = ownState(setup.providerState).retiredRecords ?? [];
      if (retired.length === 0) continue;
      const kept = retired.filter((record) => !removed.has(recordKey(record)));
      if (kept.length === retired.length) continue;
      if (kept.length === 0) await dropSetupState(transaction, ctx, setup.id, ["retiredRecords"]);
      else await mergeSetupState(transaction, ctx, setup.id, { retiredRecords: kept });
    }
    await appendAuditEvent(transaction, ctx, {
      action: "domain.dns.retired_records.clear",
      targetType: "domain",
      targetId: domainId,
      safeMetadata: { domainId, requestedCount: removed.size },
    });
  });
  return findDomainView(ctx, domainId);
}

// ------------------------------------------------------------- removal

/**
 * Each provider call of a removal has its own timeout; a Finish then waits
 * up to `settleMs` for calls that outlived it. Mutable for tests only.
 */
