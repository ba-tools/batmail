"use client";

import { useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { Check, CircleCheck, CircleDashed, Loader2, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { adminApi, AdminApiError, type AdminDomain } from "@/components/admin/admin-api";
import { CopyValue, FoundInstead } from "@/components/admin/domains-admin";
import { CloudflareDns } from "@/components/onboarding/steps/cloudflare-dns";
import { useMailDates } from "@/components/mail/mail-format";
import { dnsRecordPurpose, domainErrorKey, type DomainErrorKey } from "@/components/admin/domain-errors";
import {
  dnsCheckState,
  recordProgress,
  recordWay,
  type RecordProgress,
} from "@/modules/onboarding/domain/onboarding";

/**
 * The DNS records the domain's providers need, to add by hand or, at
 * Cloudflare, by Batmail. Once they are added (the owner says so, or Batmail
 * did it) Batmail looks them up, now and then by itself;
 * the provider confirms when all are there. Going on meanwhile is fine.
 */
export function DnsRecords({
  domain,
  disabled,
  onChecked,
}: {
  domain: AdminDomain;
  disabled: boolean;
  onChecked: () => Promise<unknown>;
}) {
  const t = useTranslations("onboarding.dns");
  const tErrors = useTranslations("admin.domains.errors");
  const tProviders = useTranslations("admin.providers");
  const format = useFormatter();
  const { relativeTime } = useMailDates();
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<DomainErrorKey | null>(null);
  const setups = domain.setups.filter((setup) => setup.serves.receiving || setup.serves.sending);
  const check = dnsCheckState(domain);
  const started = check !== "notStarted";
  const records = setups.flatMap((setup) =>
    setup.dnsRecords.map((record) => {
      const progress = recordProgress(record, started);
      return {
        ...record,
        way: recordWay(record),
        progress: asking && progress !== "verified" ? ("verifying" as const) : progress,
      };
    }),
  );
  const verified = domain.verification.status === "VERIFIED";
  const are = (...states: RecordProgress[]) => records.filter((record) => states.includes(record.progress)).length;
  const found = are("found", "verified");
  const waitingFor = setups
    .filter((setup) => setup.verification.status !== "VERIFIED")
    .map((setup) => tProviders(`name.${setup.provider}`));

  function status() {
    if (verified) return t("verified", { domain: domain.name });
    if (asking) return t("verifying");
    if (!started) return t("pending");
    if (check === "stopped") return t("stopped");
    if (are("wrong") > 0) return t("wrong");
    if (are("notFound") > 0) return t("notFound");
    return found === records.length ? t("found", { provider: format.list(waitingFor) }) : t("verifying");
  }

  async function ask() {
    setAsking(true);
    setError(null);
    try {
      await adminApi.verifyDomain(domain.id);
    } catch (failure) {
      setError(domainErrorKey(failure instanceof AdminApiError ? { code: failure.code, status: failure.status } : {}));
    }
    await onChecked();
    setAsking(false);
  }

  return (
    <section aria-labelledby="onboarding-dns" className="flex flex-col gap-5 rounded-2xl border bg-card p-5">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="onboarding-dns" className="flex-1 font-semibold">
            {t("title")}
          </h2>
          {records.length > 0 ? (
            <Badge variant="outline" className={verified ? "border-success/40 text-success" : "text-muted-foreground"}>
              {t(verified ? "count" : "countFound", { found, total: records.length })}
            </Badge>
          ) : null}
        </div>
        <p className="text-sm text-muted-foreground">{t("body", { domain: domain.name })}</p>
      </div>
      <CloudflareDns
        domain={domain}
        needed={are("pending", "notFound", "wrong") > 0}
        disabled={disabled || asking}
        onUpdated={onChecked}
      />
      {(["sending", "receiving"] as const).map((way) => {
        const group = records.filter((record) => record.way === way);
        return group.length === 0 ? null : (
          <div key={way} className="flex flex-col gap-2.5">
            <h3 className="text-sm font-semibold">{t(way)}</h3>
            <ul aria-label={t(way)} className="flex flex-col gap-3">
              {group.map((record) => (
                <RecordItem key={record.id} record={record} />
              ))}
            </ul>
          </div>
        );
      })}
      <div className="flex flex-col items-start gap-3">
        <div className="flex flex-col gap-0.5 text-sm">
          <p role="status">{status()}</p>
          {started && !verified && !asking && domain.dnsCheck?.checkedAt ? (
            <p className="text-muted-foreground">
              {t("lastChecked", { time: relativeTime(domain.dnsCheck.checkedAt) })}
            </p>
          ) : null}
        </div>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {tErrors(error)}
          </p>
        ) : null}
        {verified ? null : (
          <Button variant={started ? "outline" : "default"} disabled={disabled || asking} onClick={() => void ask()}>
            {asking ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
            {started ? t("checkAgain") : t("added")}
          </Button>
        )}
      </div>
    </section>
  );
}

const PROGRESS: Record<RecordProgress, { icon: typeof CircleCheck; className: string }> = {
  pending: { icon: CircleDashed, className: "border-warning/30 bg-warning/10 text-warning" },
  verifying: { icon: Loader2, className: "border-brand/40 bg-brand/10 text-brand" },
  found: { icon: Check, className: "border-brand/40 bg-brand/10 text-brand" },
  verified: { icon: CircleCheck, className: "border-success/40 bg-success/10 text-success" },
  notFound: { icon: TriangleAlert, className: "border-destructive/40 bg-destructive/10 text-destructive" },
  wrong: { icon: TriangleAlert, className: "border-destructive/40 bg-destructive/10 text-destructive" },
};

/** Each record type in its own colour, to find it at a glance. */
const TYPE_COLOURS: Record<string, string> = {
  TXT: "bg-brand/15 text-brand",
  CNAME: "bg-(--avatar-5-bg) text-(--avatar-5-fg)",
  MX: "bg-(--avatar-4-bg) text-(--avatar-4-fg)",
};

function RecordItem({
  record,
}: {
  record: AdminDomain["dnsRecords"][number] & { progress: RecordProgress };
}) {
  const t = useTranslations("onboarding.dns");
  const tDomains = useTranslations("admin.domains");
  const { icon: Icon, className } = PROGRESS[record.progress];
  return (
    <li className="overflow-hidden rounded-xl border text-sm">
      <div className="flex items-center gap-2.5 border-b bg-muted/50 px-3 py-2.5">
        <Badge variant="secondary" className={cn("rounded-md font-mono font-semibold", TYPE_COLOURS[record.type])}>
          {record.type}
        </Badge>
        <span className="min-w-0 flex-1 font-medium">{tDomains(`purpose.${dnsRecordPurpose(record)}`)}</span>
        <Badge variant="outline" className={className}>
          <Icon
            aria-hidden="true"
            className={cn(record.progress === "verifying" && "animate-spin motion-reduce:animate-none")}
          />
          {t(`progress.${record.progress}`)}
        </Badge>
      </div>
      <div className="flex flex-col gap-1.5 p-3">
        <CopyValue label={tDomains("name")} value={record.name} />
        <CopyValue label={tDomains("value")} value={record.value} />
        {record.priority === null ? null : <CopyValue label={tDomains("priority")} value={String(record.priority)} />}
        {record.progress === "wrong" && record.lookupValue ? <FoundInstead value={record.lookupValue} /> : null}
      </div>
    </li>
  );
}
