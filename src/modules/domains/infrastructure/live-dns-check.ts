import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import { publish } from "@/platform/live-updates";
import { recordHealthy, recordUnhealthy } from "@/platform/health/infrastructure/health-signals";
import type { RecordResult, WantedRecord } from "@/modules/domains/domain/dns-check";
import { lookUpRecords } from "./record-lookup";

export const LIVE_DNS_CHECK_JOB = "domains.check_dns";
const HOUR_MS = 60 * 60 * 1000;

/** Verified domains in use: their records are looked up again each hour. */
function liveDomains() {
  return { lifecycle: "ACTIVE", verified: true } as const;
}

export async function scheduleLiveDnsChecks(ctx: RequestContext, now = new Date()) {
  const domains = await prisma.domain.findMany({ where: liveDomains(), select: { id: true }, orderBy: { id: "asc" } });
  const bucket = Math.floor(now.getTime() / HOUR_MS);
  for (const domain of domains) {
    await enqueueJob(prisma, ctx, {
      queue: "maintenance",
      type: LIVE_DNS_CHECK_JOB,
      payload: { domainId: domain.id },
      idempotencyKey: `domain-dns:${domain.id}:${bucket}`,
      runAt: now,
      maxAttempts: 2,
    });
  }
  return domains.length;
}

/**
 * Looks a verified domain's records up again: those of the providers it
 * receives and sends through. Each record's status is kept for the Domains
 * page. A record DNS says is gone or changed is a failure (the warning
 * shows); all of them found clears it. A lookup nobody answered changes
 * nothing.
 */
export async function checkLiveDns(
  ctx: RequestContext,
  domainId: string,
  lookUp: (domain: string, records: readonly WantedRecord[]) => Promise<Array<RecordResult | null>> = lookUpRecords,
) {
  const domain = await prisma.domain.findFirst({
    where: { id: domainId, ...liveDomains() },
    select: {
      name: true,
      receivingEnabled: true,
      sendingEnabled: true,
      receivingConnectionId: true,
      sendingConnectionId: true,
      providerSetups: {
        where: { archivedAt: null, connection: { status: "ACTIVE" } },
        select: {
          connectionId: true,
          dnsRecords: { select: { id: true, type: true, name: true, value: true, lookupStatus: true } },
        },
      },
    },
  });
  if (!domain) return null;
  const inUse = domain.providerSetups.filter(
    (setup) =>
      (domain.receivingEnabled && setup.connectionId === domain.receivingConnectionId) ||
      (domain.sendingEnabled && setup.connectionId === domain.sendingConnectionId),
  );
  const records = inUse.flatMap((setup) => setup.dnsRecords);
  if (records.length === 0) return null;
  const results = await lookUp(domain.name, records);

  let changed = false;
  for (const [index, record] of records.entries()) {
    const result = results[index];
    if (!result || result.status === record.lookupStatus) continue;
    changed = true;
    await prisma.domainDnsRecord.updateMany({
      where: { id: record.id },
      data: { lookupStatus: result.status, lookupValue: result.value },
    });
  }
  if (changed) await publish("settings");

  const missing = results.filter((result) => result && result.status !== "FOUND").length;
  const answered = results.filter((result) => result !== null).length;
  if (missing > 0) {
    await recordUnhealthy({ kind: "domain_dns", subjectId: domainId, code: "DNS_RECORDS_MISSING" });
  } else if (answered === records.length) {
    await recordHealthy({ kind: "domain_dns", subjectId: domainId });
  }
  return { records: records.length, missing, answered };
}
