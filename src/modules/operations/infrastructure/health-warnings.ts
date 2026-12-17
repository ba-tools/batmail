import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { HEALTH_THRESHOLDS, type HealthKind } from "@/platform/health/infrastructure/health-signals";

/** An email that failed this many times is reported (it is still retried). */
const UNSTORED_AFTER_ATTEMPTS = 3;
/** Only recent mail: an old failure the owner already saw doesn't stay up forever. */
const UNSTORED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type HealthWarning =
  | {
      kind: "provider_key";
      connectionId: string;
      name: string;
      provider: string;
      since: string;
      code: string | null;
    }
  | {
      kind: "domain_dns" | "domain_receiving" | "domain_sending";
      domainId: string;
      domain: string;
      since: string;
      code: string | null;
    }
  | { kind: "unstored_mail"; domainId: string; domain: string; count: number };

/**
 * What needs the owner now, most fundamental first: a provider key that
 * stopped working, DNS records gone, mail that can't be fetched or sent,
 * and mail that couldn't be stored. A domain's own warnings stay quiet while
 * the key it relies on is the cause.
 */
export async function listHealthWarnings(_ctx: RequestContext, now = new Date()): Promise<HealthWarning[]> {
  const signals = (await prisma.healthSignal.findMany({ where: { failures: { gt: 0 } } })).filter(
    (signal) => signal.failures >= (HEALTH_THRESHOLDS[signal.kind as HealthKind] ?? Infinity) && signal.failingSince,
  );
  const keyIds = signals.filter((signal) => signal.kind === "provider_key").map((signal) => signal.subjectId);
  const domainIds = signals.filter((signal) => signal.kind !== "provider_key").map((signal) => signal.subjectId);
  const unstored = await prisma.inboundReceipt.groupBy({
    by: ["domainId"],
    where: {
      status: "failed",
      attemptCount: { gte: UNSTORED_AFTER_ATTEMPTS },
      firstSeenAt: { gte: new Date(now.getTime() - UNSTORED_WINDOW_MS) },
    },
    _count: { _all: true },
  });
  const [connections, domains] = await Promise.all([
    prisma.providerConnection.findMany({
      where: { id: { in: keyIds }, status: "ACTIVE" },
      select: { id: true, name: true, provider: true },
    }),
    prisma.domain.findMany({
      where: { id: { in: [...domainIds, ...unstored.map((row) => row.domainId)] }, lifecycle: "ACTIVE" },
      select: { id: true, name: true, receivingConnectionId: true, sendingConnectionId: true },
    }),
  ]);
  const connectionById = new Map(connections.map((connection) => [connection.id, connection]));
  const domainById = new Map(domains.map((domain) => [domain.id, domain]));
  const failingKeys = new Set(keyIds.filter((id) => connectionById.has(id)));

  const warnings: HealthWarning[] = [];
  for (const signal of signals) {
    const since = signal.failingSince!.toISOString();
    if (signal.kind === "provider_key") {
      const connection = connectionById.get(signal.subjectId);
      if (!connection) continue;
      warnings.push({
        kind: "provider_key",
        connectionId: connection.id,
        name: connection.name,
        provider: connection.provider,
        since,
        code: signal.lastFailureCode,
      });
      continue;
    }
    const domain = domainById.get(signal.subjectId);
    if (!domain) continue;
    if (signal.kind === "domain_receiving" && domain.receivingConnectionId && failingKeys.has(domain.receivingConnectionId)) continue;
    if (signal.kind === "domain_sending" && domain.sendingConnectionId && failingKeys.has(domain.sendingConnectionId)) continue;
    warnings.push({
      kind: signal.kind as "domain_dns" | "domain_receiving" | "domain_sending",
      domainId: domain.id,
      domain: domain.name,
      since,
      code: signal.lastFailureCode,
    });
  }
  for (const row of unstored) {
    const domain = domainById.get(row.domainId);
    if (domain) warnings.push({ kind: "unstored_mail", domainId: domain.id, domain: domain.name, count: row._count._all });
  }
  const order = ["provider_key", "domain_dns", "domain_receiving", "domain_sending", "unstored_mail"];
  return warnings.sort(
    (a, b) =>
      order.indexOf(a.kind) - order.indexOf(b.kind) ||
      ("domain" in a ? a.domain : a.name).localeCompare("domain" in b ? b.domain : b.name),
  );
}
