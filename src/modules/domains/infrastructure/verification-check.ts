import type { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import { publish } from "@/platform/live-updates";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import type { ProviderName } from "@/platform/email-providers/capabilities";
import { resolveConnectionAdapter } from "@/modules/providers";
import { beginProviderWork } from "@/modules/domains/application/domain-provider-work";
import { nextDnsCheck } from "@/modules/domains/domain/dns-check";
import {
  DomainControlError,
  findDomainView,
  isSwitching,
  providerError,
  recordKey,
  summarizeSetups,
  verifyDomainControl,
} from "./domain-control";
import { lockDomainSwitch } from "./domain-lock";
import { lookUpRecords } from "./record-lookup";
import { checkLiveDns } from "./live-dns-check";

/** Domains whose DNS records are due to be looked up. */
export function dueForDnsCheck(now: Date) {
  return {
    lifecycle: "ACTIVE",
    verified: false,
    dnsCheckNextAt: { lte: now },
  } satisfies Prisma.DomainWhereInput;
}

const checkSelect = {
  id: true,
  name: true,
  receivingConnectionId: true,
  sendingConnectionId: true,
  dnsCheckStartedAt: true,
  providerSetups: {
    where: { archivedAt: null, providerDomainId: { not: null }, connection: { status: "ACTIVE" } },
    select: {
      id: true,
      connectionId: true,
      provider: true,
      providerDomainId: true,
      providerState: true,
      verificationStatus: true,
      verificationRequestedAt: true,
      dnsRecords: { select: { id: true, type: true, name: true, value: true, priority: true, status: true } },
    },
  },
} satisfies Prisma.DomainSelect;

type CheckedSetup = Prisma.DomainGetPayload<{ select: typeof checkSelect }>["providerSetups"][number];

/**
 * The owner says the domain's DNS records are added: they are looked up now,
 * and by the worker for the next three days until the domain is verified.
 * Asking again starts over. A verified domain is asked about at its provider.
 */
export async function startDomainCheck(ctx: RequestContext, domainId: string) {
  const domain = await prisma.domain.findFirst({
    where: { id: domainId, lifecycle: "ACTIVE" },
    select: { name: true, verified: true },
  });
  if (!domain) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
  if (domain.verified) {
    // The owner may have just put a record back: its warning goes now.
    await checkLiveDns(ctx, domainId).catch((error: unknown) =>
      logPrivateError("domain_dns_check_failed", { domainId, errorCode: error instanceof Error ? error.name : "UNKNOWN" }),
    );
    return verifyDomainControl(ctx, domainId);
  }
  const release = beginProviderWork(ctx, domain.name);
  try {
    const now = new Date();
    await prisma.$transaction(async (transaction) => {
      await lockDomainSwitch(transaction, ctx, domainId);
      const { count } = await transaction.domain.updateMany({
        where: { id: domainId, lifecycle: "ACTIVE" },
        data: { dnsCheckStartedAt: now, dnsCheckNextAt: nextDnsCheck(now, now) },
      });
      if (count === 0) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
      await transaction.domainProviderSetup.updateMany({
        where: { domainId, archivedAt: null },
        data: { verificationRequestedAt: null },
      });
      await appendAuditEvent(transaction, ctx, {
        action: "domain.verify",
        targetType: "domain",
        targetId: domainId,
        safeMetadata: { domainId },
      });
    });
    const failure = await runCheck(ctx, domainId);
    if (failure) throw providerError(failure);
    return await findDomainView(ctx, domainId);
  } finally {
    release();
  }
}

/** The worker's look, when one is due: the owner may just have asked. */
export async function checkDomainVerification(ctx: RequestContext, domainId: string) {
  const due = await prisma.domain.count({ where: { id: domainId, ...dueForDnsCheck(new Date()) } });
  if (due > 0) await runCheck(ctx, domainId);
}

/**
 * Looks the domain's records up in DNS. A provider is asked to verify only
 * once all of its records are there, and from then on how far it is.
 * Returns the first provider failure; the check goes on at its next time.
 */
async function runCheck(ctx: RequestContext, domainId: string): Promise<unknown> {
  const domain = await prisma.domain.findFirst({
    where: { id: domainId, lifecycle: "ACTIVE", dnsCheckStartedAt: { not: null } },
    select: checkSelect,
  });
  if (!domain?.dnsCheckStartedAt) return null;
  const startedAt = domain.dnsCheckStartedAt;
  const setups = domain.providerSetups.filter(
    (setup) =>
      setup.verificationStatus !== "VERIFIED" &&
      (setup.connectionId === domain.receivingConnectionId ||
        setup.connectionId === domain.sendingConnectionId ||
        isSwitching(setup.providerState)),
  );
  const records = setups.flatMap((setup) => setup.dnsRecords);
  const results = await lookUpRecords(domain.name, records);
  const found = new Map(records.map((record, index) => [record.id, results[index] ?? null]));
  const now = new Date();
  // A provider asked to confirm gets its own three days.
  const from = new Date(
    Math.max(startedAt.getTime(), ...setups.map((setup) => setup.verificationRequestedAt?.getTime() ?? 0)),
  );

  const current = await prisma.$transaction(async (transaction) => {
    await lockDomainSwitch(transaction, ctx, domainId);
    // Archived, or started again meanwhile: that check counts.
    const { count } = await transaction.domain.updateMany({
      where: { id: domainId, lifecycle: "ACTIVE", dnsCheckStartedAt: startedAt },
      data: { dnsCheckedAt: now, dnsCheckNextAt: nextDnsCheck(from, now) },
    });
    if (count === 0) return false;
    for (const [id, result] of found) {
      // Nothing answered: what was found before stands.
      if (!result) continue;
      await transaction.domainDnsRecord.updateMany({
        where: { id },
        data: { lookupStatus: result.status, lookupValue: result.value },
      });
    }
    await publish("settings", transaction);
    return true;
  });
  if (!current) return null;

  let failure: unknown = null;
  for (const setup of setups) {
    const complete = setup.dnsRecords.every((record) => {
      const result = found.get(record.id);
      return record.status === "VERIFIED" || !result || result.status === "FOUND";
    });
    if (!complete) continue;
    try {
      await askProvider(ctx, domainId, setup, startedAt);
    } catch (error) {
      failure ??= error;
      logPrivateError("domain_verification_check_failed", {
        domainId,
        provider: setup.provider,
        errorCode: error instanceof MailProviderError ? error.code : "DOMAIN_VERIFICATION_CHECK_FAILED",
      });
    }
  }
  return failure;
}

/** Asks the provider to verify, once; after that, reads where it stands. */
async function askProvider(ctx: RequestContext, domainId: string, setup: CheckedSetup, startedAt: Date) {
  const { adapter } = await resolveConnectionAdapter(ctx, setup.connectionId);
  if (!adapter.domainSetup || !setup.providerDomainId) return;
  // A provider that gave up is asked again: the records are there now.
  const gaveUp = setup.verificationStatus === "FAILED" || setup.verificationStatus === "PARTIALLY_FAILED";
  if (setup.verificationRequestedAt && !gaveUp) {
    const snapshot = await adapter.domainSetup.getDomain(setup.providerDomainId);
    await record(ctx, domainId, setup, snapshot, startedAt, setup.verificationRequestedAt);
    return;
  }
  const snapshot = await adapter.domainSetup.verifyDomain(setup.providerDomainId);
  await record(ctx, domainId, setup, snapshot, startedAt, new Date());
}

type Snapshot = Awaited<
  ReturnType<NonNullable<Awaited<ReturnType<typeof resolveConnectionAdapter>>["adapter"]["domainSetup"]>["getDomain"]>
>;

async function record(
  ctx: RequestContext,
  domainId: string,
  setup: { id: string; provider: string },
  snapshot: Snapshot,
  startedAt: Date,
  requestedAt: Date,
) {
  const now = new Date();
  await prisma.$transaction(async (transaction) => {
    await lockDomainSwitch(transaction, ctx, domainId);
    // Archived, deleted, verified or started again meanwhile: leave it be.
    const current = await transaction.domainProviderSetup.findFirst({
      where: {
        id: setup.id,
        archivedAt: null,
        verificationStatus: { not: "VERIFIED" },
        domain: { lifecycle: "ACTIVE", dnsCheckStartedAt: startedAt },
      },
      select: { domain: { select: { verificationStatus: true } } },
    });
    if (!current) return;
    // It was asked to look, so "not started" only means it hasn't yet.
    const status =
      snapshot.verificationStatus === "NOT_STARTED" || snapshot.verificationStatus === "UNKNOWN"
        ? "PENDING"
        : snapshot.verificationStatus;
    const statuses = new Map(snapshot.records.map((entry) => [recordKey(entry), entry.status]));
    const records = await transaction.domainDnsRecord.findMany({
      where: { setupId: setup.id },
      select: { id: true, type: true, name: true, value: true, priority: true, status: true },
    });
    for (const entry of records) {
      const answer = statuses.get(recordKey(entry));
      if (!answer || answer === entry.status) continue;
      await transaction.domainDnsRecord.update({ where: { id: entry.id }, data: { status: answer, checkedAt: now } });
    }
    await transaction.domainProviderSetup.update({
      where: { id: setup.id },
      data: { verificationStatus: status, verificationCheckedAt: now, verificationRequestedAt: requestedAt },
    });
    const domain = await transaction.domain.findFirstOrThrow({
      where: { id: domainId },
      select: {
        receivingConnectionId: true,
        sendingConnectionId: true,
        providerSetups: {
          select: { connectionId: true, verificationStatus: true, sendingEnabled: true, receivingEnabled: true },
        },
      },
    });
    const { verified, verificationStatus } = summarizeSetups(domain, domain.providerSetups);
    await transaction.domain.update({
      where: { id: domainId },
      data: {
        verified,
        verificationStatus,
        verificationCheckedAt: now,
        dnsCheckNextAt: verified ? null : nextDnsCheck(requestedAt, now),
      },
    });
    if (verificationStatus !== current.domain.verificationStatus) {
      await appendAuditEvent(transaction, ctx, {
        action: "domain.refresh",
        targetType: "domain",
        targetId: domainId,
        safeMetadata: { domainId, provider: setup.provider as ProviderName, verificationStatus },
      });
    }
    await publish("settings", transaction);
  });
}
