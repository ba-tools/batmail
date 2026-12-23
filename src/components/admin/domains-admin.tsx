"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import {
  Archive,
  ChevronDown,
  Cloud,
  Copy,
  Globe,
  KeyRound,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Webhook,
} from "lucide-react";
import { toast } from "sonner";
import { KeyHint } from "@/components/admin/key-hint";
import { cn } from "@/lib/utils";
import { ProviderBeta } from "@/components/brand/provider-beta";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ConfirmPermanentDialog } from "@/components/mail/confirm-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useMailDates } from "@/components/mail/mail-format";
import { dnsCheckState } from "@/modules/onboarding/domain/onboarding";
import { AdminPage } from "@/components/admin/admin-page";
import {
  adminApi,
  AdminApiError,
  type AdminDomain,
  type CleanupOption,
  type DirectionChoice,
  type DnsPlan,
  type DomainLifecyclePlan,
  type LifecycleResult,
  type DomainSetup,
  type ProviderConnection,
  type ProviderName,
} from "@/components/admin/admin-api";
import {
  dnsRecordPurpose,
  dnsRecordState,
  domainErrorKey,
} from "@/components/admin/domain-errors";

/** One DNS record Batmail may delete or put back, with exactly what changes. */
function DnsCleanupLabel({ dns }: { dns: NonNullable<CleanupOption["dns"]> }) {
  const t = useTranslations("admin.domains");
  const record = `${dns.type} ${dns.name}`;
  return (
    <>
      <span>
        {dns.action === "delete"
          ? t("cleanupDnsDelete", { record })
          : dns.removes && dns.removes.length > 0
            ? t("cleanupDnsSpf", { record, terms: dns.removes.join(" ") })
            : t("cleanupDnsRevert", { record })}
      </span>
      <code className="break-all text-xs text-muted-foreground">
        {dns.priority === null ? "" : `${dns.priority} `}
        {dns.content}
        {dns.action === "revert" ? ` → ${dns.newPriority == null ? "" : `${dns.newPriority} `}${dns.newContent}` : ""}
      </code>
    </>
  );
}

function useDomainError() {
  const t = useTranslations("admin.domains.errors");
  return (error: unknown) => {
    const key = domainErrorKey(
      error instanceof AdminApiError ? { code: error.code, status: error.status } : {},
    );
    // A restore refused for addresses in use names them.
    if (key === "DOMAIN_ADDRESS_IN_USE" && error instanceof AdminApiError && error.addresses.length > 0) {
      toast.error(t("addressesInUse", { count: error.addresses.length, list: error.addresses.join(", ") }));
      return;
    }
    toast.error(t(key));
  };
}

export function DomainsAdmin() {
  const t = useTranslations("admin.domains");
  const showError = useDomainError();
  const [domains, setDomains] = useState<AdminDomain[] | null>(null);
  const [cloudflare, setCloudflare] = useState(false);
  const [failed, setFailed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [plan, setPlan] = useState<{ domain: AdminDomain; plan: DnsPlan } | null>(null);
  const [changing, setChanging] = useState<AdminDomain | null>(null);
  // Archiving or deleting a domain, and restoring an archive.
  const [ending, setEnding] = useState<{ domain: AdminDomain; mode: "archive" | "delete" } | null>(null);
  const [restoring, setRestoring] = useState<AdminDomain | null>(null);
  const [tab, setTab] = useState<"active" | "archived">("active");

  const load = useCallback(() => {
    adminApi
      .domains()
      .then((body) => {
        setDomains(body.data ?? []);
        setCloudflare(body.integrations?.cloudflareDns?.configured === true);
        setFailed(false);
      })
      .catch(() => setFailed(true));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function act(key: string, work: () => Promise<unknown>, success: string) {
    setBusy(key);
    try {
      await work();
      toast.success(success);
      load();
      return true;
    } catch (error) {
      showError(error);
      return false;
    } finally {
      setBusy(null);
    }
  }

  // Archiving or deleting is committed inside Batmail before any cleanup
  // outside: cleanup that couldn't be done yet is a warning.
  function reportLifecycle(domain: AdminDomain, result: LifecycleResult) {
    if (result.lifecycle === "ARCHIVING") {
      toast.warning(t("archivingWaiting", { domain: domain.name, count: result.openReceipts }));
    } else if (result.lifecycle === "ARCHIVED") {
      toast.success(t("archived", { domain: domain.name }));
    } else {
      toast.success(t("deleted", { domain: domain.name }));
    }
    if (result.cleanup.errorCode) toast.warning(t("cleanupUnfinished", { domain: domain.name }));
  }

  async function lifecycle(
    domain: AdminDomain,
    work: () => Promise<{ data: LifecycleResult }>,
  ): Promise<"done" | "failed" | "changed"> {
    setBusy(`lifecycle:${domain.id}`);
    try {
      const body = await work();
      reportLifecycle(domain, body.data);
      load();
      return "done";
    } catch (error) {
      showError(error);
      // The plan changed since it was shown: the dialog shows it again.
      return error instanceof AdminApiError && error.code === "DOMAIN_LIFECYCLE_PLAN_CHANGED" ? "changed" : "failed";
    } finally {
      setBusy(null);
    }
  }

  async function cleanup(domain: AdminDomain) {
    setBusy(`cleanup:${domain.id}`);
    try {
      const body = await adminApi.finishCleanup(domain.id);
      if (body.data.errorCode) toast.warning(t("cleanupUnfinished", { domain: domain.name }));
      else toast.success(t("cleanupDone", { domain: domain.name }));
      load();
    } catch (error) {
      showError(error);
    } finally {
      setBusy(null);
    }
  }

  async function verifyRestore(domain: AdminDomain) {
    setBusy(`verify:${domain.id}`);
    try {
      const body = await adminApi.verifyDomain(domain.id);
      if (body.restore?.lifecycle === "ACTIVE") toast.success(t("restored", { domain: domain.name }));
      else toast.warning(t("restoreUnfinished", { domain: domain.name }));
      load();
    } catch (error) {
      showError(error);
    } finally {
      setBusy(null);
    }
  }

  async function previewDns(domain: AdminDomain) {
    setBusy(`dns:${domain.id}`);
    try {
      const body = await adminApi.previewDns(domain.id);
      setPlan({ domain, plan: body.data });
    } catch (error) {
      showError(error);
    } finally {
      setBusy(null);
    }
  }

  const active = (domains ?? []).filter((domain) => domain.lifecycle === "ACTIVE");
  const archived = (domains ?? []).filter((domain) => domain.lifecycle !== "ACTIVE");

  return (
    <AdminPage
      title={t("title")}
      description={t("description")}
      actions={
        <Button onClick={() => setAdding(true)}>
          <Plus />
          {t("add")}
        </Button>
      }
    >
      {domains === null && !failed ? (
        <div className="flex flex-col gap-3" role="status" aria-label={t("loading")}>
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
        </div>
      ) : failed ? (
        <div className="flex flex-col items-start gap-3 rounded-2xl border bg-card p-5">
          <p className="text-sm">{t("loadFailed")}</p>
          <Button variant="outline" onClick={load}>
            {t("retry")}
          </Button>
        </div>
      ) : (
        <Tabs value={tab} onValueChange={(value) => setTab(value as "active" | "archived")}>
          <TabsList>
            <TabsTrigger value="active">{t("tabActive", { count: active.length })}</TabsTrigger>
            <TabsTrigger value="archived">{t("tabArchived", { count: archived.length })}</TabsTrigger>
          </TabsList>
          <TabsContent value="active" className="mt-3">
            {active.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed bg-card/50 p-12 text-center">
                <Globe className="size-6 text-muted-foreground" aria-hidden="true" />
                <p className="font-medium">{t("emptyTitle")}</p>
                <p className="text-sm text-muted-foreground">{t("emptyBody")}</p>
              </div>
            ) : (
              <ul className="flex flex-col gap-3" aria-label={t("listLabel")}>
                {active.map((domain) => (
                  <li key={domain.id}>
                    <DomainCard
                      domain={domain}
                      cloudflare={cloudflare}
                      busy={busy}
                      onRefresh={() =>
                        void act(`refresh:${domain.id}`, () => adminApi.refreshDomain(domain.id), t("refreshed"))
                      }
                      onVerify={() =>
                        void act(`verify:${domain.id}`, () => adminApi.verifyDomain(domain.id), t("recordsChecked"))
                      }
                      onRepairWebhook={() =>
                        void act(`webhook:${domain.id}`, () => adminApi.repairWebhook(domain.id), t("webhookRepaired"))
                      }
                      onFixDns={() => void previewDns(domain)}
                      onChangeProviders={() => setChanging(domain)}
                      onFinishSwitch={() =>
                        domain.switchId &&
                        void act(
                          `finish:${domain.id}`,
                          () => adminApi.finishSwitch(domain.id, domain.switchId!),
                          t("switchFinished"),
                        )
                      }
                      onClearRetired={() =>
                        // Only the records shown are confirmed removed.
                        void act(
                          `retired:${domain.id}`,
                          () => adminApi.clearRetiredRecords(domain.id, domain.setups.flatMap((setup) => setup.retiredRecords ?? [])),
                          t("retiredCleared"),
                        )
                      }
                      onArchive={() => setEnding({ domain, mode: "archive" })}
                      onDelete={() => setEnding({ domain, mode: "delete" })}
                    />
                  </li>
                ))}
              </ul>
            )}
          </TabsContent>
          <TabsContent value="archived" className="mt-3">
            {archived.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed bg-card/50 p-12 text-center">
                <Archive className="size-6 text-muted-foreground" aria-hidden="true" />
                <p className="font-medium">{t("archivedEmptyTitle")}</p>
                <p className="text-sm text-muted-foreground">{t("archivedEmptyBody")}</p>
              </div>
            ) : (
              <ul className="flex flex-col gap-3" aria-label={t("archivedListLabel")}>
                {archived.map((domain) => (
                  <li key={domain.id}>
                    <ArchivedDomainCard
                      domain={domain}
                      busy={busy}
                      onRestore={() => setRestoring(domain)}
                      onDelete={() => setEnding({ domain, mode: "delete" })}
                      onCheckArchive={() => void lifecycle(domain, () => adminApi.finishArchive(domain.id))}
                      onDiscardReceipts={() => void lifecycle(domain, () => adminApi.finishArchive(domain.id, true))}
                      onCleanup={() => void cleanup(domain)}
                      onVerifyRestore={() => void verifyRestore(domain)}
                      onCancelRestore={() =>
                        void act(`restore:${domain.id}`, () => adminApi.cancelRestore(domain.id), t("restoreCancelled"))
                      }
                    />
                  </li>
                ))}
              </ul>
            )}
          </TabsContent>
        </Tabs>
      )}
      <AddDomainDialog
        open={adding}
        onOpenChange={setAdding}
        cloudflare={cloudflare}
        onAdded={(domain, setUpDns) => {
          load();
          if (setUpDns) void previewDns(domain);
        }}
        onRestoreArchive={(name) => {
          const archive = archived.find((domain) => domain.name === name && domain.lifecycle === "ARCHIVED");
          if (archive) {
            setTab("archived");
            setRestoring(archive);
          }
        }}
      />
      <ChangeProvidersDialog
        domain={changing}
        onClose={() => setChanging(null)}
        onChanged={() => {
          setChanging(null);
          load();
        }}
      />
      <LifecycleDialog
        // A fresh dialog (and typed name) for each domain and action.
        // Sibling keys must differ: both dialogs sit closed side by side.
        key={ending ? `lifecycle:${ending.mode}:${ending.domain.id}` : "lifecycle:none"}
        target={ending}
        busy={busy !== null}
        onClose={() => setEnding(null)}
        onConfirm={async (cleanupIds, planHash, confirmName) => {
          if (!ending) return "failed";
          const { domain, mode } = ending;
          const outcome = await lifecycle(domain, () =>
            mode === "archive"
              ? adminApi.archiveDomain(domain.id, cleanupIds, planHash)
              : adminApi.deleteDomain(domain.id, confirmName, cleanupIds, planHash),
          );
          if (outcome === "done") setEnding(null);
          return outcome;
        }}
      />
      <RestoreDialog
        key={`restore:${restoring?.id ?? "none"}`}
        domain={restoring}
        onClose={() => setRestoring(null)}
        onRestored={() => {
          setRestoring(null);
          load();
        }}
      />
      <DnsPlanDialog
        plan={plan}
        busy={busy !== null}
        onClose={() => setPlan(null)}
        onApply={async () => {
          if (!plan) return;
          const applied = await act(
            `dns-apply:${plan.domain.id}`,
            () => adminApi.applyDns(plan.domain.id),
            t("dnsApplied"),
          );
          if (applied) setPlan(null);
        }}
      />
    </AdminPage>
  );
}

export function StatusChip({ tone, children }: { tone: "good" | "warn" | "off"; children: React.ReactNode }) {
  return (
    <Badge
      variant="outline"
      className={cn(
        tone === "good" && "border-success/40 text-success",
        tone === "warn" && "border-warning/50 text-warning",
        tone === "off" && "text-muted-foreground",
      )}
    >
      {children}
    </Badge>
  );
}

function DomainCard({
  domain,
  cloudflare,
  busy,
  onRefresh,
  onVerify,
  onRepairWebhook,
  onFixDns,
  onChangeProviders,
  onFinishSwitch,
  onClearRetired,
  onArchive,
  onDelete,
}: {
  domain: AdminDomain;
  cloudflare: boolean;
  busy: string | null;
  onRefresh: () => void;
  onVerify: () => void;
  onRepairWebhook: () => void;
  onFixDns: () => void;
  onChangeProviders: () => void;
  onFinishSwitch: () => void;
  onClearRetired: () => void;
  onArchive: () => void;
  onDelete: () => void;
}) {
  const t = useTranslations("admin.domains");
  const tProviders = useTranslations("admin.providers");
  const { relativeTime } = useMailDates();
  const [confirmFinish, setConfirmFinish] = useState(false);
  const verified = domain.verification.status === "VERIFIED";
  const dnsCheck = dnsCheckState(domain);
  const fixDns = cloudflare || domain.dnsAutomation;
  const setups = domain.setups.filter((setup) => setup.serves.receiving || setup.serves.sending);
  // Records a finished switch made unnecessary, per provider.
  const retired = domain.setups.filter((setup) => (setup.retiredRecords ?? []).length > 0);
  const switching = domain.setups.find((setup) => setup.switching);
  const missing = domain.dnsRecords.filter((record) => dnsRecordState(record) !== "found").length;
  const webhookHealthy = setups.every((setup) => setup.webhook.fetched || setup.webhook.status === "ENABLED");
  const label = (connection: AdminDomain["receiving"]) =>
    connection ? tProviders(`name.${connection.provider}`) : "";
  // Added with its providers still to choose.
  const unserved = !domain.receiving && !domain.sending;

  return (
    <Collapsible className="rounded-2xl border bg-card">
      <div className="flex flex-wrap items-center gap-2 p-4">
        <h2 className="min-w-0 flex-1 truncate text-base font-semibold max-sm:basis-full">{domain.name}</h2>
        <StatusChip tone={verified ? "good" : "warn"}>
          {verified ? t("chip.active") : t("chip.pending")}
        </StatusChip>
        <StatusChip tone={domain.receiving ? (domain.capabilities.receiving ? "good" : "warn") : "off"}>
          {domain.receiving
            ? t("chip.receiving", { provider: label(domain.receiving) })
            : t("chip.receivingOff")}
        </StatusChip>
        <StatusChip tone={domain.sending ? (domain.capabilities.sending ? "good" : "warn") : "off"}>
          {domain.sending
            ? t("chip.sending", { provider: label(domain.sending) })
            : t("chip.sendingOff")}
        </StatusChip>
        {unserved ? (
          <StatusChip tone="warn">{t("chip.noProviders")}</StatusChip>
        ) : (missing > 0 || !webhookHealthy) && (
          <StatusChip tone="warn">{t("chip.setupNeeded")}</StatusChip>
        )}
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="sm" className="group/details">
            {t("details")}
            <ChevronDown className="transition-transform group-data-[state=open]/details:rotate-180" />
          </Button>
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent>
        <div className="flex flex-col gap-6 border-t p-4">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="flex-1 font-medium">{t("dnsTitle")}</h3>
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={onRefresh}>
              <RefreshCw />
              {t("refreshStatus")}
            </Button>
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={onVerify}>
              <ShieldCheck />
              {t("checkDns")}
            </Button>
            {fixDns && (
              <Button size="sm" disabled={busy !== null} onClick={onFixDns}>
                <Cloud />
                {t("fixDns")}
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={busy !== null || Boolean(switching)} onClick={onChangeProviders}>
              {unserved ? t("chooseProviders") : t("changeProviders")}
            </Button>
          </div>
          <p className="-mt-4 text-sm text-muted-foreground">
            {fixDns ? t("dnsHelpCloudflare") : t("dnsHelpManual")}
          </p>
          {switching && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-warning/40 bg-warning/5 p-3 text-sm" role="status">
              <p className="flex-1">
                {t("switchingBody", { provider: tProviders(`name.${switching.provider}`) })}
              </p>
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => setConfirmFinish(true)}>
                {t("finishSwitch")}
              </Button>
            </div>
          )}
          {dnsCheck === "notStarted" || verified ? null : (
            <p className="text-sm text-muted-foreground">
              {dnsCheck === "stopped"
                ? t("dnsCheck.stopped")
                : domain.dnsCheck?.checkedAt
                  ? t("dnsCheck.running", { time: relativeTime(domain.dnsCheck.checkedAt) })
                  : null}
            </p>
          )}
          {setups.map((setup) => (
            <SetupSection
              key={setup.id}
              setup={setup}
              connectionName={setup.connectionName}
              busy={busy}
              onRepairWebhook={onRepairWebhook}
            />
          ))}
          {retired.map((setup) => (
            <section key={setup.id} className="flex flex-col gap-2" aria-label={t("noLongerNeeded", {
              provider: tProviders(`name.${setup.provider}`),
            })}>
              <h4 className="font-medium">
                {t("noLongerNeeded", { provider: tProviders(`name.${setup.provider}`) })}
              </h4>
              <p className="text-sm text-muted-foreground">{t("noLongerNeededBody")}</p>
              <ul className="flex flex-col divide-y overflow-hidden rounded-xl border text-sm">
                {setup.retiredRecords.map((record) => (
                  <li key={`${record.type}-${record.name}-${record.value}`} className="flex flex-col gap-1 p-3">
                    <Badge variant="secondary" className="w-fit font-mono">
                      {record.type}
                    </Badge>
                    <CopyValue label={t("name")} value={record.name} />
                    <CopyValue
                      label={t("value")}
                      value={record.priority === null ? record.value : `${record.priority} ${record.value}`}
                    />
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {retired.length > 0 && (
            <div>
              <Button variant="outline" size="sm" disabled={busy !== null} onClick={onClearRetired}>
                {t("retiredRemoved")}
              </Button>
            </div>
          )}
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <KeyRound className="size-4" aria-hidden="true" />
            <span>{t("keysInProviders")}</span>
            <Link href="/admin/providers" className="underline underline-offset-4">
              {t("openProviders")}
            </Link>
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={busy !== null || Boolean(switching)} onClick={onArchive}>
              <Archive />
              {t("archive")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="text-destructive"
              disabled={busy !== null || Boolean(switching)}
              onClick={onDelete}
            >
              <Trash2 />
              {t("delete")}
            </Button>
          </div>
        </div>
      </CollapsibleContent>
      <ConfirmPermanentDialog
        open={confirmFinish}
        onOpenChange={setConfirmFinish}
        title={t("finishSwitchTitle")}
        description={t("finishSwitchBody", {
          provider: switching ? tProviders(`name.${switching.provider}`) : "",
        })}
        confirmLabel={t("finishSwitch")}
        onConfirm={() => {
          setConfirmFinish(false);
          onFinishSwitch();
        }}
      />
    </Collapsible>
  );
}

/** One provider's part of a domain: what it serves, its DNS records and its webhook. */
export function SetupSection({
  setup,
  connectionName,
  busy,
  onRepairWebhook,
}: {
  setup: DomainSetup;
  connectionName: string;
  busy: string | null;
  onRepairWebhook: () => void;
}) {
  const t = useTranslations("admin.domains");
  const tProviders = useTranslations("admin.providers");
  const { fullTime } = useMailDates();
  const webhookHealthy = setup.webhook.status === "ENABLED";
  const serves =
    setup.serves.receiving && setup.serves.sending
      ? "both"
      : setup.serves.receiving
        ? "receiving"
        : "sending";
  return (
    <section className="flex flex-col gap-3" aria-label={t("setupTitle", {
      provider: tProviders(`name.${setup.provider}`),
      connection: connectionName,
    })}>
      <div className="flex flex-wrap items-baseline gap-2">
        <h4 className="font-medium">
          {t("setupTitle", { provider: tProviders(`name.${setup.provider}`), connection: connectionName })}
        </h4>
        <KeyHint hint={setup.keyHint} />
        <span className="text-sm text-muted-foreground">{t(`setupServes.${serves}`)}</span>
      </div>
      {setup.notes?.sendingNote === "SENDING_NEEDS_WORKERS_PAID" && (
        <p className="text-sm text-muted-foreground">{t("note.sendingNeedsPaid")}</p>
      )}
      {setup.provider === "cloudflare" && setup.serves.sending && (
        // No look-up, so a send that may have gone stays for review.
        <p className="text-sm text-muted-foreground">{t("note.cloudflareStrictSending")}</p>
      )}
      {setup.provider === "cloudflare" && setup.serves.receiving && (
        <p className="text-sm text-muted-foreground">{t("note.cloudflareDropBox")}</p>
      )}
      {setup.provider === "ses" && setup.notes?.receivingNote === "SES_REGION_CANNOT_RECEIVE" && (
        <p className="text-sm text-muted-foreground">
          {t("note.sesRegionCannotReceive", { region: setup.notes.region ?? "" })}
        </p>
      )}
      {setup.provider === "ses" && setup.notes?.receivingNote === "SES_RECEIVING_PERMISSION_DENIED" && (
        <p className="text-sm text-muted-foreground">{t("note.sesReceivingPermissionDenied")}</p>
      )}
      {setup.provider === "ses" && setup.serves.sending && setup.notes?.sendingNote === "SES_SANDBOX" && (
        <p className="text-sm text-muted-foreground">{t("note.sesSandbox")}</p>
      )}
      {setup.provider === "ses" && setup.serves.sending && setup.notes?.sendingNote === "SES_SENDING_PAUSED" && (
        <p className="text-sm text-muted-foreground">{t("note.sesSendingPaused")}</p>
      )}
      {setup.provider === "ses" && setup.serves.sending && (
        // No idempotency or look-up, as with Cloudflare.
        <p className="text-sm text-muted-foreground">{t("note.sesStrictSending")}</p>
      )}
      {setup.provider === "ses" && setup.serves.receiving && (
        <p className="text-sm text-muted-foreground">{t("note.sesDropBox")}</p>
      )}
      <ul className="flex flex-col divide-y overflow-hidden rounded-xl border">
        {setup.dnsRecords.map((record) => {
          const state = dnsRecordState(record);
          return (
            <li key={record.id} className="flex flex-col gap-1.5 p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary" className="font-mono">
                  {record.type}
                </Badge>
                <span className="flex-1 text-muted-foreground">
                  {t(`purpose.${dnsRecordPurpose(record)}`)}
                </span>
                <StatusChip tone={state === "found" ? "good" : "warn"}>{t(`record.${state}`)}</StatusChip>
              </div>
              <CopyValue label={t("name")} value={record.name} />
              <CopyValue
                label={t("value")}
                value={record.priority === null ? record.value : `${record.priority} ${record.value}`}
              />
              {state === "wrong" && record.lookupValue ? <FoundInstead value={record.lookupValue} /> : null}
            </li>
          );
        })}
      </ul>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h5 className="flex flex-1 items-center gap-2 text-sm font-medium">
            <Webhook className="size-4" aria-hidden="true" />
            {t("webhookTitle")}
          </h5>
          {setup.webhook.fetched ? null : (
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={onRepairWebhook}>
              {t("repairWebhook")}
            </Button>
          )}
        </div>
        {setup.webhook.fetched ? (
          <p className="text-sm">{setup.serves.receiving ? t("mailFetched") : t("noConnectionNeeded")}</p>
        ) : (
        <p className="text-sm">
          {webhookHealthy ? t("webhookHealthy") : t("webhookUnhealthy")}{" "}
          <span className="text-muted-foreground">
            {setup.webhook.lastValidAt
              ? t(setup.webhook.throughQueue ? "lastNotice" : "lastDelivery", {
                  time: fullTime(setup.webhook.lastValidAt),
                })
              : t("noDeliveryYet")}
          </span>
        </p>
        )}
      </div>
    </section>
  );
}

/** The value DNS has in place of the one a record needs. */
export function FoundInstead({ value }: { value: string }) {
  const t = useTranslations("admin.domains");
  return (
    <p className="flex items-center gap-2 text-xs text-destructive">
      <span className="w-14 shrink-0">{t("foundInstead")}</span>
      <code className="min-w-0 flex-1 rounded-md bg-destructive/10 px-2.5 py-1.5 break-all">{value}</code>
    </p>
  );
}

export function CopyValue({ label, value }: { label: string; value: string }) {
  const t = useTranslations("admin.domains");
  return (
    <div className="flex items-center gap-2">
      <span className="w-14 shrink-0 text-xs text-muted-foreground">{label}</span>
      <code className="min-w-0 flex-1 truncate rounded-md bg-well px-2.5 py-1.5 text-xs text-foreground" title={value}>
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

type DirectionState = { provider: ProviderName | "none"; connectionId: string | null };

/** The provider's default connection, else any. */
function preferredConnection(
  connections: ProviderConnection[],
  provider: ProviderName | "none" | null,
) {
  return (
    connections
      .filter((connection) => provider === null || connection.provider === provider)
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))[0] ?? null
  );
}

function DirectionPicker({
  id,
  label,
  value,
  onChange,
  connections,
}: {
  id: string;
  label: string;
  value: DirectionState;
  onChange: (value: DirectionState) => void;
  connections: ProviderConnection[];
}) {
  const t = useTranslations("admin.domains");
  const tProviders = useTranslations("admin.providers");
  const providers = [...new Set(connections.map((connection) => connection.provider))];
  const ofProvider = connections.filter((connection) => connection.provider === value.provider);
  return (
    <div className="grid gap-2">
      <Label htmlFor={`${id}-provider`}>{label}</Label>
      <Select
        value={value.provider}
        onValueChange={(provider) => {
          const next = provider as DirectionState["provider"];
          const fallback = next === "none" ? null : preferredConnection(connections, next);
          onChange({ provider: next, connectionId: fallback?.id ?? null });
        }}
      >
        <SelectTrigger id={`${id}-provider`} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {providers.map((provider) => (
            <SelectItem key={provider} value={provider}>
              {tProviders(`name.${provider}`)} <ProviderBeta provider={provider} />
            </SelectItem>
          ))}
          <SelectItem value="none">{t("none")}</SelectItem>
        </SelectContent>
      </Select>
      {value.provider !== "none" && ofProvider.length > 1 && (
        <div className="grid gap-1.5 ps-3">
          <Label htmlFor={`${id}-connection`} className="text-xs text-muted-foreground">
            {t("connection")}
          </Label>
          <Select
            value={value.connectionId ?? undefined}
            onValueChange={(connectionId) => onChange({ ...value, connectionId })}
          >
            <SelectTrigger id={`${id}-connection`} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ofProvider.map((connection) => (
                <SelectItem key={connection.id} value={connection.id}>
                  {connection.isDefault ? t("defaultConnection", { name: connection.name }) : connection.name}{" "}
                  <KeyHint hint={connection.key.hint} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
    </div>
  );
}

function choice(value: DirectionState): DirectionChoice {
  if (value.provider === "none") return null;
  return value.connectionId
    ? { provider: value.provider, connectionId: value.connectionId }
    : { provider: value.provider };
}

/**
 * Adding a domain: name → receive with → send with → the
 * connection for each (the provider's default, or another) → DNS.
 */
export function AddDomainDialog({
  open,
  onOpenChange,
  cloudflare,
  onAdded,
  onRestoreArchive,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cloudflare: boolean;
  onAdded: (domain: AdminDomain, setUpDns: boolean) => void;
  /** The name has an archive: restore it instead. */
  onRestoreArchive: (name: string) => void;
}) {
  const t = useTranslations("admin.domains");
  const showError = useDomainError();
  const [connections, setConnections] = useState<ProviderConnection[] | null>(null);
  const [name, setName] = useState("");
  const [receiving, setReceiving] = useState<DirectionState>({ provider: "none", connectionId: null });
  const [sending, setSending] = useState<DirectionState>({ provider: "none", connectionId: null });
  const [setUpDns, setSetUpDns] = useState(false);
  const [saving, setSaving] = useState(false);
  // The name has an archive: restore it, or start afresh beside it.
  const [archiveExists, setArchiveExists] = useState(false);

  useEffect(() => {
    if (!open) return;
    let current = true;
    adminApi
      .providers()
      .then((body) => {
        if (!current) return;
        const list = body.data ?? [];
        setConnections(list);
        // Pre-select a default both ways.
        const first = preferredConnection(list, null);
        const initial: DirectionState = first
          ? { provider: first.provider, connectionId: first.id }
          : { provider: "none", connectionId: null };
        setReceiving(initial);
        setSending(initial);
      })
      .catch(() => current && setConnections([]));
    return () => {
      current = false;
    };
  }, [open]);

  const nothingPicked = receiving.provider === "none" && sending.provider === "none";

  async function add(fresh: boolean) {
    if (nothingPicked) return;
    setSaving(true);
    try {
      const created = await adminApi.addDomain({
        domain: name.trim().toLowerCase(),
        receiving: choice(receiving),
        sending: choice(sending),
        ...(fresh ? { fresh: true } : {}),
      });
      toast.success(t("added", { domain: created.data.name }));
      setName("");
      setArchiveExists(false);
      onOpenChange(false);
      onAdded(created.data, setUpDns);
    } catch (error) {
      if (error instanceof AdminApiError && error.code === "DOMAIN_ARCHIVE_EXISTS") setArchiveExists(true);
      else showError(error);
    } finally {
      setSaving(false);
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    await add(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{t("addTitle")}</DialogTitle>
            <DialogDescription>{t("addDescription")}</DialogDescription>
          </DialogHeader>
          {connections !== null && connections.length === 0 ? (
            <div className="flex flex-col items-start gap-2 rounded-xl border border-dashed p-3.5 text-sm">
              <p>{t("noConnections")}</p>
              <Button asChild variant="outline" size="sm">
                <Link href="/admin/providers">{t("openProviders")}</Link>
              </Button>
            </div>
          ) : (
            <>
              <div className="grid gap-2">
                <Label htmlFor="new-domain-name">{t("domainName")}</Label>
                <Input
                  id="new-domain-name"
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value);
                    setArchiveExists(false);
                  }}
                  placeholder={t("domainHint")}
                  autoComplete="off"
                  required
                />
              </div>
              {connections === null ? (
                <Skeleton className="h-24" />
              ) : (
                <>
                  <DirectionPicker
                    id="new-domain-receiving"
                    label={t("receiveWith")}
                    value={receiving}
                    onChange={setReceiving}
                    connections={connections}
                  />
                  <DirectionPicker
                    id="new-domain-sending"
                    label={t("sendWith")}
                    value={sending}
                    onChange={setSending}
                    connections={connections}
                  />
                  {nothingPicked && (
                    <p className="text-sm text-warning" role="status">
                      {t("needsDirection")}
                    </p>
                  )}
                </>
              )}
              {archiveExists && (
                <div className="flex flex-col gap-2 rounded-xl border border-warning/40 bg-warning/5 p-3 text-sm" role="alert">
                  <p>{t("archiveExists", { domain: name.trim().toLowerCase() })}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => {
                        const archiveName = name.trim().toLowerCase();
                        onOpenChange(false);
                        setArchiveExists(false);
                        onRestoreArchive(archiveName);
                      }}
                    >
                      <RotateCcw />
                      {t("restoreArchive")}
                    </Button>
                    <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => void add(true)}>
                      {t("startAfresh")}
                    </Button>
                  </div>
                </div>
              )}
              {cloudflare && (
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox checked={setUpDns} onCheckedChange={(value) => setSetUpDns(value === true)} />
                  <span>{t("setUpDnsAfter")}</span>
                </label>
              )}
            </>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t("cancel")}
            </Button>
            <Button
              type="submit"
              disabled={saving || !name.trim() || nothingPicked || !connections?.length}
            >
              {t("addAction")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Moving a domain to other providers: the same pickers as
 * adding one. The old receiving provider keeps taking mail until the switch
 * is finished.
 */
function ChangeProvidersDialog({
  domain,
  onClose,
  onChanged,
}: {
  domain: AdminDomain | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const t = useTranslations("admin.domains");
  return (
    <Dialog open={domain !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("changeTitle", { domain: domain?.name ?? "" })}</DialogTitle>
          <DialogDescription>{t("changeDescription")}</DialogDescription>
        </DialogHeader>
        {domain && <ChangeProvidersForm key={domain.id} domain={domain} onClose={onClose} onChanged={onChanged} />}
      </DialogContent>
    </Dialog>
  );
}

function initialDirection(connection: AdminDomain["receiving"]): DirectionState {
  return connection
    ? { provider: connection.provider, connectionId: connection.id }
    : { provider: "none", connectionId: null };
}

function ChangeProvidersForm({
  domain,
  onClose,
  onChanged,
}: {
  domain: AdminDomain;
  onClose: () => void;
  onChanged: () => void;
}) {
  const t = useTranslations("admin.domains");
  const showError = useDomainError();
  const [connections, setConnections] = useState<ProviderConnection[] | null>(null);
  const [receiving, setReceiving] = useState<DirectionState>(() => initialDirection(domain.receiving));
  const [sending, setSending] = useState<DirectionState>(() => initialDirection(domain.sending));
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let current = true;
    adminApi
      .providers()
      .then((body) => current && setConnections(body.data ?? []))
      .catch(() => current && setConnections([]));
    return () => {
      current = false;
    };
  }, []);
  const nothingPicked = receiving.provider === "none" && sending.provider === "none";
  const unchanged =
    choiceKey(receiving) === choiceKey(initialDirection(domain.receiving)) &&
    choiceKey(sending) === choiceKey(initialDirection(domain.sending));

  return (
    <form
      className="grid gap-4"
      onSubmit={async (event) => {
        event.preventDefault();
        if (nothingPicked || unchanged) return;
        setSaving(true);
        try {
          await adminApi.changeProviders(domain.id, {
            receiving: choice(receiving),
            sending: choice(sending),
          });
          toast.success(t("providersChanged", { domain: domain.name }));
          onChanged();
        } catch (error) {
          showError(error);
        } finally {
          setSaving(false);
        }
      }}
    >
      {connections === null ? (
        <Skeleton className="h-24" />
      ) : (
        <>
          <DirectionPicker
            id="change-domain-receiving"
            label={t("receiveWith")}
            value={receiving}
            onChange={setReceiving}
            connections={connections}
          />
          <DirectionPicker
            id="change-domain-sending"
            label={t("sendWith")}
            value={sending}
            onChange={setSending}
            connections={connections}
          />
          {nothingPicked && (
            <p className="text-sm text-warning" role="status">
              {t("needsDirection")}
            </p>
          )}
          <p className="text-xs text-muted-foreground">{t("changeKeepsMail")}</p>
        </>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {t("cancel")}
        </Button>
        <Button type="submit" disabled={saving || nothingPicked || unchanged || !connections?.length}>
          {t("changeAction")}
        </Button>
      </DialogFooter>
    </form>
  );
}

function choiceKey(value: DirectionState) {
  return value.provider === "none" ? "none" : `${value.provider}:${value.connectionId ?? "default"}`;
}

/**
 * An archived domain, or one archiving, being restored or being deleted:
 * what it is doing, and what can be done with it.
 */
function ArchivedDomainCard({
  domain,
  busy,
  onRestore,
  onDelete,
  onCheckArchive,
  onDiscardReceipts,
  onCleanup,
  onVerifyRestore,
  onCancelRestore,
}: {
  domain: AdminDomain;
  busy: string | null;
  onRestore: () => void;
  onDelete: () => void;
  onCheckArchive: () => void;
  onDiscardReceipts: () => void;
  onCleanup: () => void;
  onVerifyRestore: () => void;
  onCancelRestore: () => void;
}) {
  const t = useTranslations("admin.domains");
  const dates = useMailDates();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const chip =
    domain.lifecycle === "ARCHIVING"
      ? t("chip.archiving")
      : domain.lifecycle === "RESTORING"
        ? t("chip.restoring")
        : domain.lifecycle === "DELETED"
          ? t("chip.deleting")
          : t("chip.archived");
  return (
    <div className="flex flex-col gap-3 rounded-2xl border bg-card p-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="min-w-0 flex-1 truncate text-base font-semibold max-sm:basis-full">{domain.name}</h2>
        <StatusChip tone={domain.lifecycle === "ARCHIVED" ? "off" : "warn"}>{chip}</StatusChip>
      </div>
      {domain.lifecycle === "ARCHIVED" && domain.archivedAt ? (
        <p className="text-sm text-muted-foreground">
          {t("archivedOn", { date: dates.fullTime(domain.archivedAt) })}
        </p>
      ) : null}
      {domain.lifecycle === "ARCHIVING" ? (
        <div className="flex flex-wrap items-center gap-2 text-sm" role="status">
          <p className="flex-1">{t("archivingBody", { count: domain.openReceipts })}</p>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={onCheckArchive}>
            {t("checkAgain")}
          </Button>
          {domain.openReceipts > 0 ? (
            <Button size="sm" variant="outline" className="text-destructive" disabled={busy !== null} onClick={() => setConfirmDiscard(true)}>
              {t("discardReceipts", { count: domain.openReceipts })}
            </Button>
          ) : null}
        </div>
      ) : null}
      {domain.lifecycle === "RESTORING" ? (
        <div className="flex flex-wrap items-center gap-2 text-sm" role="status">
          <p className="flex-1">{t("restoringBody")}</p>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={onVerifyRestore}>
            <ShieldCheck />
            {t("verify")}
          </Button>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={onRestore}>
            {t("restoreContinue")}
          </Button>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={onCancelRestore}>
            {t("restoreCancel")}
          </Button>
        </div>
      ) : null}
      {domain.lifecycle === "DELETED" ? (
        <p className="text-sm" role="status">
          {domain.purgePending ? t("deletingContent") : t("deletingOutside")}
        </p>
      ) : null}
      {domain.cleanupPending ? (
        <div className="flex flex-wrap items-center gap-2 text-sm" role="status">
          <p className="flex-1">{t("cleanupPendingBody")}</p>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={onCleanup}>
            {t("finishCleanup")}
          </Button>
        </div>
      ) : null}
      {domain.lifecycle === "ARCHIVED" ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy !== null || domain.cleanupPending} onClick={onRestore}>
            <RotateCcw />
            {t("restore")}
          </Button>
          <Button size="sm" variant="outline" className="text-destructive" disabled={busy !== null} onClick={onDelete}>
            <Trash2 />
            {t("delete")}
          </Button>
        </div>
      ) : null}
      <ConfirmPermanentDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title={t("discardTitle", { count: domain.openReceipts })}
        description={t("discardBody", { domain: domain.name, count: domain.openReceipts })}
        confirmLabel={t("discardReceipts", { count: domain.openReceipts })}
        onConfirm={() => {
          setConfirmDiscard(false);
          onDiscardReceipts();
        }}
      />
    </div>
  );
}

/**
 * Archiving or deleting a domain: what stops or goes
 * inside Batmail, what stays outside (and may still receive mail and
 * cost), and what the owner may tick to clean up there; nothing is ticked.
 * Deleting needs the domain's name typed.
 */
function LifecycleDialog({
  target,
  busy,
  onClose,
  onConfirm,
}: {
  target: { domain: AdminDomain; mode: "archive" | "delete" } | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: (cleanup: string[], planHash: string, confirmName: string) => Promise<"done" | "failed" | "changed">;
}) {
  const t = useTranslations("admin.domains");
  const tProviders = useTranslations("admin.providers");
  const [typed, setTyped] = useState("");
  const [plan, setPlan] = useState<DomainLifecyclePlan | null>(null);
  const [planFailed, setPlanFailed] = useState(false);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [attempt, setAttempt] = useState(0);
  const domain = target?.domain ?? null;
  const deleting = target?.mode === "delete";
  const name = domain?.name ?? "";
  const matches = !deleting || (typed.trim().toLowerCase() === name && name !== "");

  useEffect(() => {
    if (!domain) return;
    let current = true;
    adminApi
      .lifecyclePlan(domain.id)
      .then((body) => current && setPlan(body.data))
      .catch(() => current && setPlanFailed(true));
    return () => {
      current = false;
    };
  }, [domain, attempt]);
  const loadPlan = () => {
    setPlanFailed(false);
    setAttempt((value) => value + 1);
  };
  const toggle = (id: string, value: boolean) =>
    setTicked((current) => {
      const next = new Set(current);
      if (value) next.add(id);
      else next.delete(id);
      return next;
    });
  const providers = plan
    ? [...new Set(plan.retained.map((item) => `${tProviders(`name.${item.provider}`)} (${item.connectionName})`))].join(", ")
    : "";

  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!plan || !matches) return;
            void onConfirm([...ticked], plan.planHash, typed).then((outcome) => {
              if (outcome === "changed") {
                setPlan(null);
                setTicked(new Set());
                loadPlan();
              }
            });
          }}
        >
          <DialogHeader>
            <DialogTitle>{deleting ? t("deleteTitle", { domain: name }) : t("archiveTitle", { domain: name })}</DialogTitle>
            <DialogDescription>{deleting ? t("deleteBody") : t("archiveBody")}</DialogDescription>
          </DialogHeader>
          {plan ? (
            <>
              <section className="flex flex-col gap-2" aria-label={t("insideTitle")}>
                <h3 className="text-sm font-medium">{t("insideTitle")}</h3>
                <ul className="flex list-disc flex-col gap-1 ps-5 text-sm">
                  <li>{t("insideStops")}</li>
                  <li>
                    {plan.inside.addresses.length === 0
                      ? t("insideNoAddresses")
                      : deleting
                        ? t("insideDeleteAddresses", { count: plan.inside.addresses.length, list: plan.inside.addresses.join(", ") })
                        : t("insideArchiveAddresses", { count: plan.inside.addresses.length, list: plan.inside.addresses.join(", ") })}
                  </li>
                  {deleting ? (
                    <>
                      <li>{t("insideDeleteMessages", { count: plan.inside.messageCount })}</li>
                      <li>{t("insideDeleteDrafts", { count: plan.inside.draftCount })}</li>
                    </>
                  ) : (
                    <li>{t("insideArchiveMessages", { count: plan.inside.messageCount })}</li>
                  )}
                  {plan.inside.pendingSends > 0 ? (
                    <li>{t("insidePendingSends", { count: plan.inside.pendingSends })}</li>
                  ) : null}
                  {plan.inside.openReceipts > 0 ? (
                    <li>
                      {deleting
                        ? t("insideDiscardReceipts", { count: plan.inside.openReceipts })
                        : t("insideWaitReceipts", { count: plan.inside.openReceipts })}
                    </li>
                  ) : null}
                </ul>
                {deleting ? <p className="text-sm text-muted-foreground">{t("deleteBackups")}</p> : null}
              </section>
              <section className="flex flex-col gap-2" aria-label={t("outsideTitle")}>
                <h3 className="text-sm font-medium">{t("outsideTitle")}</h3>
                <p className="text-sm">
                  {plan.retained.length > 0 ? t("outsideKept", { providers }) : t("outsideNothing")}
                </p>
                {plan.retained.length > 0 ? (
                  <p className="text-sm text-warning">{t("outsideRisk")}</p>
                ) : null}
                {plan.cleanupBlocked ? (
                  <p className="text-sm text-muted-foreground">{t("outsideBlocked", { domain: name })}</p>
                ) : plan.cleanup.length > 0 ? (
                  <ul className="flex flex-col gap-3" aria-label={t("cleanupLabel")}>
                    {plan.cleanup.map((option) => (
                      <li key={option.id} className="flex items-start gap-3 text-sm">
                        <Checkbox
                          id={`cleanup-${option.id}`}
                          checked={ticked.has(option.id)}
                          onCheckedChange={(value) => toggle(option.id, value === true)}
                          className="mt-0.5"
                        />
                        <Label htmlFor={`cleanup-${option.id}`} className="flex min-w-0 flex-col items-start gap-1 font-normal">
                          {option.kind === "dns_record" && option.dns ? (
                            <DnsCleanupLabel dns={option.dns} />
                          ) : option.kind === "provider_setup" ? (
                            t("cleanupSetup", {
                              provider: tProviders(`name.${option.provider}`),
                              connection: option.connectionName,
                            })
                          ) : option.resource === "sending_domain" ? (
                            t("cleanupSendingDomain", { domain: name })
                          ) : (
                            t("cleanupProviderDomain", { domain: name, provider: tProviders(`name.${option.provider}`) })
                          )}
                        </Label>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {plan.dnsRecords.length > 0 ? (
                  <Collapsible>
                    <CollapsibleTrigger asChild>
                      <Button type="button" variant="ghost" size="sm" className="group/dns -ms-2">
                        {t("dnsKept", { count: plan.dnsRecords.length })}
                        <ChevronDown className="transition-transform group-data-[state=open]/dns:rotate-180" />
                      </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      <p className="text-sm text-muted-foreground">{t("dnsKeptBody")}</p>
                      <ul className="mt-2 flex flex-col gap-1">
                        {plan.dnsRecords.map((record) => (
                          <li key={`${record.type}:${record.name}:${record.value}`} className="flex flex-col gap-0.5">
                            <code className="break-all text-xs">
                              {record.type} {record.name} {record.priority === null ? "" : `${record.priority} `}
                              {record.value}
                            </code>
                            <span className="text-xs text-muted-foreground">
                              {record.removes && record.removes.length > 0
                                ? t(`dnsManual.${record.reason}Spf`, { terms: record.removes.join(" ") })
                                : record.restoreTo
                                  ? t(`dnsManual.${record.reason}Restore`, { value: record.restoreTo })
                                  : t(`dnsManual.${record.reason}`)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </CollapsibleContent>
                  </Collapsible>
                ) : null}
              </section>
              {deleting ? (
                <div className="flex flex-col gap-2">
                  <Label htmlFor="delete-domain-name">{t("deleteConfirmLabel", { domain: name })}</Label>
                  <Input
                    id="delete-domain-name"
                    autoComplete="off"
                    spellCheck={false}
                    value={typed}
                    onChange={(event) => setTyped(event.target.value)}
                  />
                </div>
              ) : null}
            </>
          ) : (
            <PlanState failed={planFailed} onRetry={loadPlan} />
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button type="submit" variant={deleting ? "destructive" : "default"} disabled={!plan || !matches || busy}>
              {deleting ? t("deleteAction") : t("archiveAction")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function PlanState({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  const t = useTranslations("admin.domains");
  return failed ? (
    <div className="flex flex-wrap items-center gap-2 text-sm" role="alert">
      <p className="flex-1">{t("planFailed")}</p>
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>
        {t("retry")}
      </Button>
    </div>
  ) : (
    <p className="text-sm text-muted-foreground" role="status">
      {t("planLoading")}
    </p>
  );
}

/**
 * Restoring an archive: the same pickers as adding a domain. What it
 * had at a chosen provider is reused; mail sent to it while archived isn't
 * collected. It is active once verified.
 */
function RestoreDialog({
  domain,
  onClose,
  onRestored,
}: {
  domain: AdminDomain | null;
  onClose: () => void;
  onRestored: () => void;
}) {
  const t = useTranslations("admin.domains");
  const showError = useDomainError();
  const [connections, setConnections] = useState<ProviderConnection[] | null>(null);
  const [receiving, setReceiving] = useState<DirectionState>({ provider: "none", connectionId: null });
  const [sending, setSending] = useState<DirectionState>({ provider: "none", connectionId: null });
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!domain) return;
    let current = true;
    adminApi
      .providers()
      .then((body) => {
        if (!current) return;
        const list = body.data ?? [];
        setConnections(list);
        // What the archive used, where it is still there; else a default.
        const used = (direction: "receiving" | "sending") =>
          domain.setups.find((setup) =>
            list.some((connection) => connection.id === setup.connectionId) &&
            (direction === "receiving" ? setup.capabilities.receiving : setup.capabilities.sending),
          );
        const pick = (direction: "receiving" | "sending"): DirectionState => {
          const setup = used(direction);
          if (setup) return { provider: setup.provider, connectionId: setup.connectionId };
          const first = preferredConnection(list, null);
          return first ? { provider: first.provider, connectionId: first.id } : { provider: "none", connectionId: null };
        };
        setReceiving(pick("receiving"));
        setSending(pick("sending"));
      })
      .catch(() => current && setConnections([]));
    return () => {
      current = false;
    };
  }, [domain]);
  const nothingPicked = receiving.provider === "none" && sending.provider === "none";

  return (
    <Dialog open={domain !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form
          className="grid gap-4"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!domain || nothingPicked) return;
            setSaving(true);
            try {
              const body = await adminApi.restoreDomain(domain.id, {
                receiving: choice(receiving),
                sending: choice(sending),
              });
              if (body.data.lifecycle === "ACTIVE") toast.success(t("restored", { domain: domain.name }));
              else toast.warning(t("restoreUnfinished", { domain: domain.name }));
              onRestored();
            } catch (error) {
              showError(error);
            } finally {
              setSaving(false);
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("restoreTitle", { domain: domain?.name ?? "" })}</DialogTitle>
            <DialogDescription>{t("restoreBody")}</DialogDescription>
          </DialogHeader>
          {connections === null ? (
            <Skeleton className="h-24" />
          ) : connections.length === 0 ? (
            <div className="flex flex-col items-start gap-2 rounded-xl border border-dashed p-3.5 text-sm">
              <p>{t("noConnections")}</p>
              <Button asChild variant="outline" size="sm">
                <Link href="/admin/providers">{t("openProviders")}</Link>
              </Button>
            </div>
          ) : (
            <>
              <DirectionPicker
                id="restore-domain-receiving"
                label={t("receiveWith")}
                value={receiving}
                onChange={setReceiving}
                connections={connections}
              />
              <DirectionPicker
                id="restore-domain-sending"
                label={t("sendWith")}
                value={sending}
                onChange={setSending}
                connections={connections}
              />
              {nothingPicked && (
                <p className="text-sm text-warning" role="status">
                  {t("needsDirection")}
                </p>
              )}
            </>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button type="submit" disabled={saving || nothingPicked || !connections?.length}>
              {t("restoreAction")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** How many changes a plan makes, and how many records stand in its way. */
export function countPlan(plan: DnsPlan | null) {
  const count = (...actions: string[]) =>
    (plan?.records ?? []).filter((record) => actions.includes(record.action)).length;
  return { conflicts: count("CONFLICT"), changes: count("CREATE", "UPDATE") };
}

/** A DMARC record the plan adds or changes. */
function changesDmarc(record: DnsPlan["records"][number]) {
  return (
    (record.action === "CREATE" || record.action === "UPDATE") &&
    record.type === "TXT" &&
    /^_dmarc\./i.test(record.name) &&
    /^"?v=DMARC1\s*(;|$)/i.test(record.content.trim())
  );
}

/** Each record a plan adds, changes or leaves, in full. */
export function DnsPlanRecords({ plan }: { plan: DnsPlan }) {
  const t = useTranslations("admin.domains");
  const { records } = plan;
  const { conflicts } = countPlan(plan);
  const dmarc = records.some(changesDmarc);
  return (
    <>
      <ul className="flex max-h-[50dvh] flex-col divide-y overflow-y-auto rounded-xl border text-sm">
        {records.map((record, index) => (
          <li key={`${record.type}-${record.name}-${index}`} className="flex flex-col gap-1.5 p-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant="outline"
                className={cn(
                  record.action === "CONFLICT" && "border-destructive/50 text-destructive",
                  record.action === "UNCHANGED" && "text-muted-foreground",
                )}
              >
                {t(`plan.${record.action}`)}
              </Badge>
              <span className="font-mono text-xs">{record.type}</span>
              <span className="min-w-0 flex-1 font-mono text-xs break-all">{record.name}</span>
            </div>
            {/* The exact value that will be written, in full. */}
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 ps-1 text-xs">
              {record.before !== undefined && (
                <>
                  <dt className="text-muted-foreground">{t("planBefore")}</dt>
                  <dd className="font-mono break-all text-muted-foreground">{record.before}</dd>
                </>
              )}
              <dt className="text-muted-foreground">{record.before !== undefined ? t("planAfter") : t("value")}</dt>
              <dd className="font-mono break-all">{record.content}</dd>
              {record.priority !== null && (
                <>
                  <dt className="text-muted-foreground">{t("priority")}</dt>
                  <dd className="font-mono">{record.priority}</dd>
                </>
              )}
            </dl>
          </li>
        ))}
      </ul>
      {dmarc && <p className="text-sm text-muted-foreground">{t("planDmarc")}</p>}
      {conflicts > 0 && (
        <p className="text-sm text-destructive" role="alert">
          {t("planConflict")}
        </p>
      )}
    </>
  );
}

export function DnsPlanDialog({
  plan,
  busy,
  onClose,
  onApply,
}: {
  plan: { domain: AdminDomain; plan: DnsPlan } | null;
  busy: boolean;
  onClose: () => void;
  onApply: () => void;
}) {
  const t = useTranslations("admin.domains");
  const { conflicts, changes } = countPlan(plan?.plan ?? null);
  return (
    <Dialog open={plan !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("planTitle", { zone: plan?.plan.zoneName ?? "" })}</DialogTitle>
          <DialogDescription>{t("planDescription")}</DialogDescription>
        </DialogHeader>
        {plan ? <DnsPlanRecords plan={plan.plan} /> : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button disabled={busy || conflicts > 0} onClick={onApply}>
            {changes > 0 ? t("applyChanges", { count: changes }) : t("applyVerify")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
