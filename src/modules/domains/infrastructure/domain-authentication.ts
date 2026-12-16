import { prisma } from "@/platform/db/prisma";
import type { RequestContext } from "@/platform/context";
import {
  assessAuthentication,
  FINDING_CODES,
  type AuthenticationReport,
  type CheckState,
  type DnsLookup,
  type Finding,
} from "@/modules/domains/domain/auth-health";
import { systemDns } from "@/modules/domains/infrastructure/system-dns";
import { listSuppressions } from "@/modules/deliverability";

/**
 * Each active domain's SPF/DKIM/DMARC check: run when the owner asks
 * (in the request, like the other owner-initiated DNS checks)
 * and once a day by the worker; the last result is kept per domain.
 */

export class DomainAuthenticationError extends Error {
  constructor(public readonly code: "DOMAIN_NOT_FOUND") {
    super(code);
    this.name = "DomainAuthenticationError";
  }
}

export type DomainAuthenticationView = {
  domainId: string;
  name: string;
  sends: boolean;
  check: (AuthenticationReport & { checkedAt: string }) | null;
};

const STATES: readonly CheckState[] = ["GOOD", "ATTENTION", "PROBLEM", "UNKNOWN", "NOT_USED"];

function state(value: string): CheckState {
  return (STATES as readonly string[]).includes(value) ? (value as CheckState) : "UNKNOWN";
}

/** Stored findings read back; only known codes and plain strings survive. */
function readFindings(value: unknown): Finding[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const finding = item as Record<string, unknown>;
    if (!(FINDING_CODES as readonly string[]).includes(String(finding.code))) return [];
    if (!["SPF", "DKIM", "DMARC"].includes(String(finding.check))) return [];
    return [
      {
        check: finding.check as Finding["check"],
        code: finding.code as Finding["code"],
        severity: (["ok", "info", "attention", "problem", "unknown"].includes(String(finding.severity))
          ? finding.severity
          : "unknown") as Finding["severity"],
        ...(typeof finding.name === "string" ? { name: finding.name.slice(0, 255) } : {}),
        ...(typeof finding.value === "string" ? { value: finding.value.slice(0, 2048) } : {}),
      },
    ];
  });
}

async function activeDomain(ctx: RequestContext, domainId: string) {
  return prisma.domain.findFirst({
    where: { id: domainId, lifecycle: "ACTIVE" },
    select: {
      id: true,
      name: true,
      sendingEnabled: true,
      sendingConnectionId: true,
      sendingConnection: { select: { provider: true } },
    },
  });
}

/** Looks the domain's records up now and keeps the result. */
export async function checkDomainAuthentication(
  ctx: RequestContext,
  domainId: string,
  dns: DnsLookup = systemDns(),
  now = new Date(),
): Promise<DomainAuthenticationView> {
  const domain = await activeDomain(ctx, domainId);
  if (!domain) throw new DomainAuthenticationError("DOMAIN_NOT_FOUND");
  const sends = Boolean(domain.sendingEnabled && domain.sendingConnectionId && domain.sendingConnection);
  const records = sends
    ? await prisma.domainDnsRecord.findMany({
        where: {
          domainId: domain.id,
          setup: { connectionId: domain.sendingConnectionId! },
        },
        select: { name: true, type: true, value: true },
        orderBy: [{ name: "asc" }, { type: "asc" }],
      })
    : [];
  const report = await assessAuthentication(
    {
      domain: domain.name,
      sending: sends ? { provider: domain.sendingConnection!.provider, records } : null,
    },
    dns,
  );
  const data = {
    spf: report.spf,
    dkim: report.dkim,
    dmarc: report.dmarc,
    findings: report.findings.slice(0, 64),
    checkedAt: now,
  };
  await prisma.domainAuthCheck.upsert({
    where: { domainId: domain.id },
    create: { domainId: domain.id, ...data },
    update: data,
  });
  return { domainId: domain.id, name: domain.name, sends, check: { ...report, checkedAt: now.toISOString() } };
}

/** The Deliverability page: each active domain's last check, and the suppression list. */
export async function readDeliverability(ctx: RequestContext) {
  const domains = await prisma.domain.findMany({
    where: { lifecycle: "ACTIVE" },
    select: {
      id: true,
      name: true,
      sendingEnabled: true,
      sendingConnectionId: true,
      authCheck: { select: { spf: true, dkim: true, dmarc: true, findings: true, checkedAt: true } },
    },
    orderBy: { name: "asc" },
  });
  const views: DomainAuthenticationView[] = domains.map((domain) => ({
    domainId: domain.id,
    name: domain.name,
    sends: Boolean(domain.sendingEnabled && domain.sendingConnectionId),
    check: domain.authCheck
      ? {
          spf: state(domain.authCheck.spf),
          dkim: state(domain.authCheck.dkim),
          dmarc: state(domain.authCheck.dmarc),
          findings: readFindings(domain.authCheck.findings),
          checkedAt: domain.authCheck.checkedAt.toISOString(),
        }
      : null,
  }));
  return { domains: views, suppressions: await listSuppressions(ctx) };
}
