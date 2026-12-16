"use client";

import { useCallback, useEffect, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import {
  CircleCheck,
  CircleHelp,
  CircleMinus,
  CircleX,
  Copy,
  MailCheck,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ConfirmPermanentDialog } from "@/components/mail/confirm-dialog";
import { AdminPage } from "@/components/admin/admin-page";
import {
  adminApi,
  type AuthFinding,
  type CheckState,
  type DomainAuthentication,
  type Suppression,
} from "@/components/admin/admin-api";

type Data = { domains: DomainAuthentication[]; suppressions: Suppression[] };

const CHECKS = ["SPF", "DKIM", "DMARC"] as const;

/** Findings that come with a record to add or correct. */
const RECORD_FINDINGS = new Set(["SPF_MISSING", "DKIM_MISSING", "DKIM_DIFFERENT", "DMARC_MISSING"]);

/** Codes the page knows; anything else (a newer server) reads as a general note. */
const KNOWN_FINDINGS = new Set([
  "SPF_OK",
  "SPF_PROVIDER_RETURN_PATH",
  "SPF_MISSING",
  "SPF_MULTIPLE",
  "SPF_PROVIDER_NOT_INCLUDED",
  "SPF_TOO_MANY_LOOKUPS",
  "SPF_ALLOWS_ANYONE",
  "SPF_NO_ALL",
  "SPF_LOOKUP_FAILED",
  "DKIM_OK",
  "DKIM_MISSING",
  "DKIM_DIFFERENT",
  "DKIM_NOT_LISTED",
  "DKIM_LOOKUP_FAILED",
  "DMARC_OK",
  "DMARC_MISSING",
  "DMARC_MULTIPLE",
  "DMARC_INVALID",
  "DMARC_MONITOR_ONLY",
  "DMARC_PARTIAL",
  "DMARC_NO_REPORTS",
  "DMARC_STRICT_SPF",
  "DMARC_WOULD_FAIL",
  "DMARC_LOOKUP_FAILED",
]);

/** Admin → Deliverability: SPF/DKIM/DMARC health and the suppression list. */
export function DeliverabilityAdmin() {
  const t = useTranslations("admin.deliverability");
  const [data, setData] = useState<Data | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    adminApi
      .deliverability()
      .then((body) => {
        setData(body.data);
        setFailed(false);
      })
      .catch(() => setFailed(true));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  return (
    <AdminPage title={t("title")} description={t("description")}>
      {data === null && !failed ? (
        <div className="flex flex-col gap-2" role="status" aria-label={t("loading")}>
          <Skeleton className="h-40" />
          <Skeleton className="h-24" />
        </div>
      ) : failed || !data ? (
        <div className="flex flex-col items-start gap-3 rounded-2xl border bg-card p-5">
          <p className="text-sm">{t("loadFailed")}</p>
          <Button variant="outline" onClick={load}>
            {t("retry")}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-10">
          <section aria-labelledby="deliverability-auth" className="flex flex-col gap-4">
            <div>
              <h2 id="deliverability-auth" className="text-lg font-semibold">
                {t("auth.title")}
              </h2>
              <p className="text-sm text-muted-foreground">{t("auth.description")}</p>
            </div>
            {data.domains.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed bg-card/50 p-12 text-center">
                <MailCheck className="size-6 text-muted-foreground" aria-hidden="true" />
                <p className="font-medium">{t("auth.emptyTitle")}</p>
                <p className="text-sm text-muted-foreground">{t("auth.emptyBody")}</p>
              </div>
            ) : (
              data.domains.map((domain) => (
                <DomainCard
                  key={domain.domainId}
                  domain={domain}
                  onChecked={(checked) =>
                    setData((current) =>
                      current
                        ? {
                            ...current,
                            domains: current.domains.map((entry) =>
                              entry.domainId === checked.domainId ? checked : entry,
                            ),
                          }
                        : current,
                    )
                  }
                />
              ))
            )}
          </section>
          <SuppressionList suppressions={data.suppressions} onChanged={load} />
        </div>
      )}
    </AdminPage>
  );
}

function StateBadge({ state }: { state: CheckState }) {
  const t = useTranslations("admin.deliverability.state");
  const Icon =
    state === "GOOD"
      ? CircleCheck
      : state === "ATTENTION"
        ? TriangleAlert
        : state === "PROBLEM"
          ? CircleX
          : state === "NOT_USED"
            ? CircleMinus
            : CircleHelp;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium",
        state === "GOOD" && "border-emerald-600/30 text-emerald-800 dark:text-emerald-300",
        state === "ATTENTION" && "border-amber-600/40 text-amber-900 dark:text-amber-300",
        state === "PROBLEM" && "border-destructive/40 text-destructive",
        (state === "UNKNOWN" || state === "NOT_USED") && "text-muted-foreground",
      )}
    >
      <Icon className="size-3.5" aria-hidden="true" />
      {t(state)}
    </span>
  );
}

function DomainCard({
  domain,
  onChecked,
}: {
  domain: DomainAuthentication;
  onChecked: (domain: DomainAuthentication) => void;
}) {
  const t = useTranslations("admin.deliverability");
  const format = useFormatter();
  const [checking, setChecking] = useState(false);
  const headingId = `deliverability-${domain.domainId}`;

  async function check() {
    setChecking(true);
    try {
      const body = await adminApi.checkAuthentication(domain.domainId);
      onChecked(body.data);
      toast.success(t("auth.checked", { domain: domain.name }));
    } catch {
      toast.error(t("auth.checkFailed"));
    } finally {
      setChecking(false);
    }
  }

  const states = domain.check
    ? { SPF: domain.check.spf, DKIM: domain.check.dkim, DMARC: domain.check.dmarc }
    : null;

  return (
    <article aria-labelledby={headingId} className="flex flex-col gap-4 rounded-2xl border bg-card p-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 id={headingId} className="truncate font-semibold">
            {domain.name}
          </h3>
          <p className="text-sm text-muted-foreground">
            {domain.check
              ? t("auth.checkedAt", {
                  time: format.dateTime(new Date(domain.check.checkedAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                })
              : t("auth.notChecked")}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void check()}
          disabled={checking}
          aria-label={t("auth.checkNowFor", { domain: domain.name })}
        >
          <RefreshCw className={cn(checking && "animate-spin")} aria-hidden="true" />
          {checking ? t("auth.checking") : t("auth.checkNow")}
        </Button>
      </header>
      {!states ? (
        <p className="text-sm text-muted-foreground">{t("auth.checkToSee")}</p>
      ) : (
        <ul className="flex flex-col divide-y">
          {CHECKS.map((check) => (
            <li key={check} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-col">
                  <span className="font-medium">{check}</span>
                  <span className="text-sm text-muted-foreground">{t(`purpose.${check}`)}</span>
                </div>
                <StateBadge state={states[check]} />
              </div>
              {states[check] === "NOT_USED" ? (
                <p className="text-sm">{t("auth.notSending")}</p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {domain.check!.findings
                    .filter((finding) => finding.check === check)
                    .map((finding, index) => (
                      <FindingLine key={`${finding.code}:${finding.name ?? ""}:${index}`} finding={finding} />
                    ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

function FindingLine({ finding }: { finding: AuthFinding }) {
  const t = useTranslations("admin.deliverability");
  const known = KNOWN_FINDINGS.has(finding.code);
  const text = known
    ? t(`finding.${finding.code}` as "finding.SPF_OK", { name: finding.name ?? "", value: finding.value ?? "" })
    : t("finding.other");
  return (
    <li className="flex flex-col gap-1.5 text-sm">
      <p className={cn(finding.severity === "problem" && "text-destructive")}>{text}</p>
      {known && RECORD_FINDINGS.has(finding.code) && finding.name && finding.value && (
        <div className="flex flex-col gap-1 rounded-md bg-muted/40 p-2">
          <CopyValue label={t("record.name")} value={finding.name} />
          <CopyValue label={t("record.value")} value={finding.value} />
        </div>
      )}
    </li>
  );
}

function CopyValue({ label, value }: { label: string; value: string }) {
  const t = useTranslations("admin.deliverability.record");
  return (
    <div className="flex items-center gap-2">
      <span className="w-12 shrink-0 text-xs text-muted-foreground">{label}</span>
      <code className="min-w-0 flex-1 truncate rounded bg-muted px-1.5 py-0.5 text-xs" title={value}>
        {value}
      </code>
      <Button
        variant="ghost"
        size="icon"
        aria-label={t("copy", { label })}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            toast.success(t("copied"));
          } catch {
            toast.error(t("copyFailed"));
          }
        }}
      >
        <Copy />
      </Button>
    </div>
  );
}

function SuppressionList({ suppressions, onChanged }: { suppressions: Suppression[]; onChanged: () => void }) {
  const t = useTranslations("admin.deliverability.suppressions");
  const format = useFormatter();
  const [removing, setRemoving] = useState<Suppression | null>(null);

  async function remove(entry: Suppression) {
    try {
      await adminApi.removeSuppression(entry.id);
      toast.success(t("removed", { address: entry.address }));
    } catch {
      toast.error(t("removeFailed"));
    } finally {
      onChanged();
    }
  }

  return (
    <section aria-labelledby="deliverability-suppressions" className="flex flex-col gap-4">
      <div>
        <h2 id="deliverability-suppressions" className="text-lg font-semibold">
          {t("title")}
        </h2>
        <p className="text-sm text-muted-foreground">{t("description")}</p>
      </div>
      {suppressions.length === 0 ? (
        <p className="rounded-2xl border border-dashed p-6 text-center text-sm text-muted-foreground">
          {t("empty")}
        </p>
      ) : (
        <ul className="flex flex-col divide-y overflow-hidden rounded-2xl border bg-card" aria-label={t("title")}>
          {suppressions.map((entry) => (
            <li key={entry.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate font-medium">{entry.address}</span>
                <span className="text-sm text-muted-foreground">
                  {t(entry.reason === "COMPLAINT" ? "complaint" : "bounce", {
                    date: format.dateTime(new Date(entry.createdAt), { dateStyle: "medium" }),
                  })}
                </span>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setRemoving(entry)}
                aria-label={t("removeFor", { address: entry.address })}
              >
                {t("remove")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ConfirmPermanentDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        title={t("confirmTitle", { address: removing?.address ?? "" })}
        description={t(removing?.reason === "COMPLAINT" ? "confirmComplaint" : "confirmBounce")}
        confirmLabel={t("confirmAction")}
        onConfirm={() => {
          if (removing) void remove(removing);
          setRemoving(null);
        }}
      />
    </section>
  );
}
