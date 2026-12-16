"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { CircleCheck, CircleDashed, Copy, ExternalLink, Loader2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { KeyHint } from "@/components/admin/key-hint";
import { AddConnectionDialog } from "@/components/admin/providers-admin";
import { adminApi, AdminApiError, type ProviderConnection, type ProviderName } from "@/components/admin/admin-api";
import { ProviderLogo } from "@/components/brand/provider-logos";
import { domainErrorKey, type DomainErrorKey } from "@/components/admin/domain-errors";
import { useOnboarding } from "@/components/onboarding/onboarding-context";
import { DnsRecords } from "@/components/onboarding/steps/dns-records";
import { LOGO_SIZE } from "@/components/onboarding/steps/provider-choices";
import { ResendKeyForm } from "@/components/onboarding/steps/resend-key";
import { StepFrame, type StepProps } from "@/components/onboarding/steps/step-frame";
import { SOURCE_URL } from "@/platform/config/version";
import {
  createKeyUrl,
  needsPublicAddress,
  providerRoles,
  providersNeedingAddress,
  type Direction,
  type SetupProvider,
} from "@/modules/onboarding/domain/onboarding";

export const PUBLIC_ADDRESS_DOCS_URL = `${SOURCE_URL}/blob/main/docs/public-address.md`;
const CLOUDFLARE_TUNNELS_URL = "https://one.dash.cloudflare.com/?to=/:account/networks/tunnels";

type Tone = "done" | "todo" | "warn";
type Picks = Partial<Record<ProviderName, ProviderConnection>>;

/**
 * Provider details: each chosen provider's key (a saved one can be picked
 * when there are several), then the domain set up at
 * those providers and the DNS records they need, all on one page. A Resend
 * key is pasted here and checked on the spot; with nothing else to connect
 * the records follow by themselves. When a choice needs a public address the
 * install lacks, how to add one.
 */
export function ConnectStep({ view, busy, headingRef, watch, onNext, onBack, onFinishLater }: StepProps) {
  const t = useTranslations("onboarding");
  const tProviders = useTranslations("admin.providers");
  const tErrors = useTranslations("admin.domains.errors");
  const { refresh } = useOnboarding();
  const [applying, setApplying] = useState(false);
  const [problem, setProblem] = useState<DomainErrorKey | null>(null);
  const { domain } = watch;
  const [connections, setConnections] = useState<ProviderConnection[] | null>(null);
  const [available, setAvailable] = useState<ProviderName[]>([]);
  const [failed, setFailed] = useState(false);
  const [adding, setAdding] = useState<ProviderName | null>(null);
  const [checking, setChecking] = useState(false);
  /** A key added or picked here goes before the default one. */
  const [picked, setPicked] = useState<Picks>({});
  const [replacing, setReplacing] = useState(false);
  const publicAddress = view.facts.publicAddress;
  const roles = providerRoles(view.choices);
  const waiting = providersNeedingAddress(view.choices, publicAddress);
  const domainName = domain?.name ?? "example.com";
  // The domain already runs on the chosen providers: its records are known.
  const applied =
    domain !== null &&
    roles.length > 0 &&
    (["receiving", "sending"] as const).every(
      (way) => (domain[way]?.provider ?? "none") === (view.choices[way] ?? "none"),
    );

  const load = useCallback(() => {
    adminApi
      .providers()
      .then((body) => {
        setConnections(Array.isArray(body.data) ? body.data : []);
        setAvailable(Array.isArray(body.available) ? body.available : []);
        setFailed(false);
      })
      .catch(() => setFailed(true));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const connectionFor = (provider: ProviderName, pick = picked) => {
    const chosen = pick[provider];
    if (chosen) return chosen;
    const used = [domain?.receiving, domain?.sending].find((entry) => entry?.provider === provider);
    const ofProvider = (connections ?? []).filter((connection) => connection.provider === provider);
    return (
      ofProvider.find((connection) => connection.id === used?.id) ??
      ofProvider.sort((a, b) => Number(b.isDefault) - Number(a.isDefault))[0] ??
      null
    );
  };
  const allConnected = connections !== null && roles.every(({ provider }) => connectionFor(provider));

  /** The install's public address is read when it starts: look again after a restart. */
  async function checkAddress() {
    setChecking(true);
    try {
      await refresh();
    } finally {
      setChecking(false);
    }
  }

  /** Sets the domain up at the chosen providers; its records show next. */
  async function apply(pick = picked) {
    if (!domain) return;
    const direction = (choice: string | null) => {
      const connection = choice && choice !== "none" ? connectionFor(choice as ProviderName, pick) : null;
      return connection ? { provider: connection.provider, connectionId: connection.id } : null;
    };
    setApplying(true);
    setProblem(null);
    try {
      await adminApi.changeProviders(domain.id, {
        receiving: direction(view.choices.receiving),
        sending: direction(view.choices.sending),
      });
      await watch.reload();
    } catch (error) {
      setProblem(domainErrorKey(error instanceof AdminApiError ? { code: error.code, status: error.status } : {}));
    } finally {
      setApplying(false);
    }
  }

  function pick(connection: ProviderConnection) {
    const next = { ...picked, [connection.provider]: connection };
    setPicked(next);
    setProblem(null);
    return next;
  }

  function keySaved(connection: ProviderConnection) {
    const next = pick(connection);
    setReplacing(false);
    setConnections((current) => [...(current ?? []), connection]);
    // Nothing else to connect: on to the records.
    if (roles.every(({ provider }) => provider === "resend")) void apply(next);
  }

  const names = (providers: readonly SetupProvider[]) =>
    providers.map((provider) => tProviders(`name.${provider}`)).join(t("connect.and"));

  return (
    <StepFrame
      title={domain ? t("connect.titleFor", { domain: domain.name }) : t("connect.title")}
      description={applied ? t("connect.bodyRecords") : t("connect.body")}
      headingRef={headingRef}
      busy={busy || applying}
      onBack={onBack}
      onFinishLater={onFinishLater}
      primary={
        applied || !allConnected
          ? { label: t("next"), disabled: !applied, onClick: () => void onNext() }
          : { label: t("connect.setUp", { domain: domainName }), disabled: !domain, onClick: () => void apply() }
      }
    >
      {failed ? (
        <div className="flex flex-col items-start gap-3 rounded-2xl border bg-card p-5">
          <p className="text-sm">{t("connect.loadFailed")}</p>
          <Button variant="outline" onClick={load}>
            {t("retry")}
          </Button>
        </div>
      ) : connections === null ? (
        <div className="flex flex-col gap-3" role="status" aria-label={t("connect.title")}>
          <Skeleton className="h-28" />
        </div>
      ) : (
        <ul className="flex flex-col gap-3">
          {roles.map(({ provider, ways }) => {
            const connection = connectionFor(provider);
            const name = tProviders(`name.${provider}`);
            const canAdd = available.includes(provider);
            const saved = connections.filter((item) => item.provider === provider);
            // With several keys saved, one is picked until the domain is set up.
            const picker =
              connection && !applied && saved.length > 1 ? (
                <KeyPicker
                  label={t("connect.pick", { provider: name })}
                  connections={saved}
                  value={connection.id}
                  disabled={busy || applying}
                  onPick={pick}
                />
              ) : null;
            const webhook = ways.some((way) => needsPublicAddress(provider, way));
            return (
              <li key={provider} className="flex flex-col gap-4 rounded-2xl border bg-card p-5">
                <div className="flex items-center gap-3">
                  <span
                    aria-hidden="true"
                    className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-secondary text-foreground"
                  >
                    <ProviderLogo provider={provider} className={LOGO_SIZE[provider]} />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <h2 className="font-semibold">{name}</h2>
                    <p className="text-sm text-muted-foreground">
                      {t(`connect.role.${roleKey(ways)}`, { domain: domainName })}
                    </p>
                  </div>
                  <span className="flex shrink-0 flex-wrap justify-end gap-1.5 max-sm:hidden">
                    {ways.map((way) => (
                      <Badge key={way} variant="secondary">
                        {t(`providers.${way}Badge`)}
                      </Badge>
                    ))}
                  </span>
                </div>
                {provider === "resend" ? (
                  connection && !replacing ? (
                    <div className="flex flex-wrap items-end gap-x-3 gap-y-2 text-sm">
                      {picker ?? (
                        <span className="flex min-h-8 flex-wrap items-center gap-2 font-medium">
                          <CircleCheck className="size-4 text-success" aria-hidden="true" />
                          <span>
                            {connection.name === name
                              ? t("connect.resend.connected")
                              : t("connect.connected", { name: connection.name })}
                          </span>
                          <KeyHint hint={connection.key.hint} />
                        </span>
                      )}
                      {applied ? null : (
                        <Button
                          variant={picker ? "outline" : "link"}
                          size={picker ? "default" : "sm"}
                          disabled={busy || applying}
                          onClick={() => {
                            setProblem(null);
                            setReplacing(true);
                          }}
                        >
                          {picker ? t("connect.resend.another") : t("connect.resend.different")}
                        </Button>
                      )}
                    </div>
                  ) : (
                    <ResendKeyForm
                      connections={connections}
                      disabled={busy || applying}
                      onSaved={keySaved}
                      onCancel={connection ? () => setReplacing(false) : undefined}
                    />
                  )
                ) : (
                  <dl className="flex flex-col gap-3">
                    <Detail
                      label={t("connect.key")}
                      tone={connection ? "done" : "todo"}
                      status={
                        connection ? (
                          <>
                            {t("connect.connected", { name: connection.name })} <KeyHint hint={connection.key.hint} />
                          </>
                        ) : (
                          t("connect.notConnected")
                        )
                      }
                    >
                      {connection ? (
                        picker
                      ) : (
                        <>
                          <p>{t(`connect.createKeyHint.${provider}`)}</p>
                          <div className="flex flex-wrap gap-2">
                            <Button variant="outline" asChild>
                              <a href={createKeyUrl(provider)} target="_blank" rel="noopener noreferrer">
                                {t("connect.createKey", { provider: name })}
                                <ExternalLink aria-hidden="true" />
                                <span className="sr-only">{t("opensNewTab")}</span>
                              </a>
                            </Button>
                            <Button disabled={!canAdd} onClick={() => setAdding(provider)}>
                              {t("connect.connect", { provider: name })}
                            </Button>
                          </div>
                          {canAdd ? null : (
                            <p className="text-warning">{t("connect.unavailable", { provider: name })}</p>
                          )}
                        </>
                      )}
                    </Detail>
                    <Detail
                      label={t("connect.notices")}
                      tone={!webhook || publicAddress ? "done" : "warn"}
                      status={
                        provider === "ses"
                          ? t("connect.noticesQueue")
                          : !webhook
                            ? t("connect.noticesNone", { provider: name })
                            : publicAddress
                              ? t("connect.noticesWebhook", { provider: name, domain: domainName })
                              : t("connect.noticesWaiting")
                      }
                    />
                  </dl>
                )}
              </li>
            );
          })}
          {applied && domain ? (
            <li>
              <DnsRecords domain={domain} disabled={busy} onChecked={watch.reload} />
            </li>
          ) : null}
          {waiting.length > 0 ? (
            <li className="flex flex-col gap-4 rounded-2xl border border-warning/40 bg-card p-5">
              <div className="flex flex-col gap-1">
                <h2 className="flex items-center gap-2 font-medium">
                  <TriangleAlert className="size-4 text-warning" aria-hidden="true" />
                  {t("connect.address.title")}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {t("connect.address.body", { providers: names(waiting), count: waiting.length })}
                </p>
              </div>
              <ol className="flex list-decimal flex-col gap-3 ps-5 text-sm">
                <li className="flex flex-col items-start gap-2">
                  <span>{t("connect.address.tunnel")}</span>
                  <Button variant="outline" size="sm" asChild>
                    <a href={CLOUDFLARE_TUNNELS_URL} target="_blank" rel="noopener noreferrer">
                      {t("connect.address.openTunnels")}
                      <ExternalLink aria-hidden="true" />
                      <span className="sr-only">{t("opensNewTab")}</span>
                    </a>
                  </Button>
                </li>
                <li className="flex flex-col gap-2">
                  <span>{t("connect.address.init")}</span>
                  <CommandLine
                    label={t("connect.address.initLabel")}
                    value={`init --public-address tunnel --webhook-url https://hooks.${domainName}`}
                  />
                </li>
                <li className="flex flex-col gap-2">
                  <span>{t("connect.address.hostname", { host: `hooks.${domainName}` })}</span>
                  <CommandLine label={t("connect.address.pathLabel")} value="^/api/webhooks/(resend|cloudflare)/" />
                  <CommandLine label={t("connect.address.serviceLabel")} value="http://web:3000" />
                </li>
                <li className="flex flex-col gap-2">
                  <span>{t("connect.address.restart")}</span>
                  <CommandLine label={t("connect.address.restartLabel")} value="docker compose up -d --wait" />
                </li>
              </ol>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" disabled={checking} onClick={() => void checkAddress()}>
                  {checking ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                  {t("connect.address.check")}
                </Button>
                <Button variant="link" asChild>
                  <a href={PUBLIC_ADDRESS_DOCS_URL} target="_blank" rel="noopener noreferrer">
                    {t("connect.address.otherWays")}
                    <ExternalLink aria-hidden="true" />
                    <span className="sr-only">{t("opensNewTab")}</span>
                  </a>
                </Button>
              </div>
              <p className="text-sm text-muted-foreground">
                {t("connect.address.later", { providers: names(waiting), count: waiting.length })}
              </p>
            </li>
          ) : null}
        </ul>
      )}
      {connections !== null && !allConnected ? (
        <p className="text-sm text-muted-foreground">{t("connect.needsAll")}</p>
      ) : null}
      {problem ? (
        <p role="alert" className="rounded-xl border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {tErrors(problem)}
        </p>
      ) : null}
      {applying && domain ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          {t("connect.settingUp", { domain: domain.name })}
        </p>
      ) : null}
      <AddConnectionDialog
        // A fresh form for each provider.
        key={adding ?? "none"}
        open={adding !== null}
        onOpenChange={(open) => !open && setAdding(null)}
        available={adding ? [adding] : []}
        connections={connections ?? []}
        onAdded={load}
      />
    </StepFrame>
  );
}

function roleKey(ways: readonly Direction[]) {
  return ways.length === 2 ? "both" : ways[0];
}

/** One of a provider's saved keys, by name and by how the key starts and ends. */
function KeyPicker({
  label,
  connections,
  value,
  disabled,
  onPick,
}: {
  label: string;
  connections: ProviderConnection[];
  value: string;
  disabled: boolean;
  onPick: (connection: ProviderConnection) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-w-48 flex-1 flex-col gap-2 text-foreground">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          const connection = connections.find((item) => item.id === next);
          if (connection) onPick(connection);
        }}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {connections.map((connection) => (
            <SelectItem key={connection.id} value={connection.id}>
              {connection.name} <KeyHint hint={connection.key.hint} />
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** One thing a provider needs, with where it stands. */
function Detail({
  label,
  tone,
  status,
  children,
}: {
  label: string;
  tone: Tone;
  status: React.ReactNode;
  children?: React.ReactNode;
}) {
  const Icon = tone === "done" ? CircleCheck : tone === "warn" ? TriangleAlert : CircleDashed;
  return (
    <div className="flex flex-col gap-1 text-sm">
      <dt className="flex items-center gap-2 font-medium">
        <Icon
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0",
            tone === "done" ? "text-success" : tone === "warn" ? "text-warning" : "text-muted-foreground",
          )}
        />
        {label}
      </dt>
      <dd className="flex flex-col items-start gap-2 ps-6 text-muted-foreground">
        <span>{status}</span>
        {children}
      </dd>
    </div>
  );
}

/** A value to copy as is: a command, a path, a service address. */
function CommandLine({ label, value }: { label: string; value: string }) {
  const t = useTranslations("admin.domains");
  return (
    <div className="flex items-start gap-2">
      <code
        aria-label={label}
        className="min-w-0 flex-1 rounded-lg bg-muted px-2.5 py-1.5 font-mono text-xs break-all"
      >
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
