"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { ExternalLink, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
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
import { Skeleton } from "@/components/ui/skeleton";
import { adminApi, AdminApiError, type AdminDomain, type DnsPlan, type DnsToken } from "@/components/admin/admin-api";
import { countPlan, DnsPlanRecords } from "@/components/admin/domains-admin";
import { domainErrorKey, type DomainErrorKey } from "@/components/admin/domain-errors";
import { ProviderLogo } from "@/components/brand/provider-logos";
import { LOGO_SIZE } from "@/components/onboarding/steps/provider-choices";
import { CREATE_DNS_TOKEN_URL, newConnectionName } from "@/modules/onboarding/domain/onboarding";

const errorKey = (failure: unknown) =>
  domainErrorKey(failure instanceof AdminApiError ? { code: failure.code, status: failure.status } : {});

/** Failures another token can solve, and what to say about the saved one. */
const TOKEN_PROBLEMS = {
  DNS_PROVIDER_NOT_CONFIGURED: null,
  DNS_PROVIDER_ZONE_NOT_FOUND: "notCovering",
  DNS_PROVIDER_INVALID_CREDENTIAL: "savedRefused",
  DNS_PROVIDER_PERMISSION_DENIED: "savedRestricted",
} as const;

const needsToken = (key: DomainErrorKey): key is keyof typeof TOKEN_PROBLEMS => key in TOKEN_PROBLEMS;

/** Offers to add the records where the domain's DNS is at Cloudflare; nothing otherwise. */
export function CloudflareDns({
  domain,
  needed,
  disabled,
  onUpdated,
}: {
  domain: AdminDomain;
  /** Some records are still to be added or corrected. */
  needed: boolean;
  disabled: boolean;
  onUpdated: () => Promise<unknown>;
}) {
  const t = useTranslations("onboarding.dns.cloudflare");
  const [atCloudflare, setAtCloudflare] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let current = true;
    adminApi
      .dnsHost(domain.id)
      .then((body) => current && setAtCloudflare(body.data?.host === "cloudflare"))
      // Not known: the records are there to add by hand.
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [domain.id]);

  if (!atCloudflare || !(needed || open)) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border bg-muted/40 p-4">
      <ProviderLogo provider="cloudflare" className={LOGO_SIZE.cloudflare} />
      <p className="min-w-48 flex-1 text-sm">{t("found", { domain: domain.name })}</p>
      <Button disabled={disabled} onClick={() => setOpen(true)}>
        {t("update")}
      </Button>
      {open ? (
        <UpdateDialog
          domain={domain}
          onClose={() => setOpen(false)}
          onUpdated={async () => {
            setOpen(false);
            toast.success(t("updated"));
            await onUpdated();
          }}
        />
      ) : null}
    </div>
  );
}

type Stage =
  | { at: "loading" }
  | { at: "token"; problem: "notCovering" | "savedRefused" | "savedRestricted" | null }
  | { at: "plan"; plan: DnsPlan }
  | { at: "failed"; error: DomainErrorKey };

/** A token, when none saved covers the domain; then each change, to confirm. */
function UpdateDialog({
  domain,
  onClose,
  onUpdated,
}: {
  domain: AdminDomain;
  onClose: () => void;
  onUpdated: () => Promise<void>;
}) {
  const t = useTranslations("onboarding.dns.cloudflare");
  const tDomains = useTranslations("admin.domains");
  const [stage, setStage] = useState<Stage>({ at: "loading" });
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<DomainErrorKey | null>(null);

  const stageFor = useCallback((failure: unknown): Stage => {
    const key = errorKey(failure);
    return needsToken(key) ? { at: "token", problem: TOKEN_PROBLEMS[key] } : { at: "failed", error: key };
  }, []);

  const preview = useCallback(
    () =>
      adminApi.previewDns(domain.id).then(
        (body): Stage => ({ at: "plan", plan: body.data }),
        stageFor,
      ),
    [domain.id, stageFor],
  );

  useEffect(() => {
    let current = true;
    void preview().then((next) => current && setStage(next));
    return () => {
      current = false;
    };
  }, [preview]);

  async function reload() {
    setStage({ at: "loading" });
    setStage(await preview());
  }

  async function apply() {
    setApplying(true);
    setError(null);
    try {
      await adminApi.applyDns(domain.id);
    } catch (failure) {
      const next = stageFor(failure);
      if (next.at === "failed") {
        // Some may have been written: show what is left.
        setError(next.error);
        setStage(await preview());
      } else {
        setStage(next);
      }
      setApplying(false);
      return;
    }
    await onUpdated();
  }

  const plan = stage.at === "plan" ? stage.plan : null;
  const { conflicts, changes } = countPlan(plan);
  return (
    <Dialog open onOpenChange={(open) => !open && !applying && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {stage.at === "token" ? t("tokenTitle") : plan ? tDomains("planTitle", { zone: plan.zoneName }) : t("update")}
          </DialogTitle>
          <DialogDescription>
            {stage.at === "token"
              ? t("tokenBody", { domain: domain.name })
              : plan
                ? tDomains("planDescription")
                : t("loading")}
          </DialogDescription>
        </DialogHeader>
        {stage.at === "loading" ? (
          <div role="status" aria-label={t("loading")} className="flex flex-col gap-2">
            <Skeleton className="h-14" />
            <Skeleton className="h-14" />
          </div>
        ) : stage.at === "token" ? (
          <TokenForm domain={domain} problem={stage.problem} onSaved={() => void reload()} onCancel={onClose} />
        ) : stage.at === "failed" ? (
          <>
            <Problem error={stage.error} />
            <DialogFooter>
              <Button variant="outline" onClick={onClose}>
                {t("cancel")}
              </Button>
              <Button onClick={() => void reload()}>{t("retry")}</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DnsPlanRecords plan={stage.plan} />
            {error ? <Problem error={error} /> : null}
            <DialogFooter>
              <Button variant="outline" disabled={applying} onClick={onClose}>
                {t("cancel")}
              </Button>
              {conflicts > 0 ? (
                <Button onClick={() => void reload()}>{t("retry")}</Button>
              ) : (
                <Button disabled={applying} onClick={() => void apply()}>
                  {applying ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                  {applying
                    ? t("applying")
                    : changes > 0
                      ? tDomains("applyChanges", { count: changes })
                      : tDomains("applyVerify")}
                </Button>
              )}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Problem({ error }: { error: DomainErrorKey }) {
  const tErrors = useTranslations("admin.domains.errors");
  return (
    <p role="alert" className="text-sm text-destructive">
      {tErrors(error)}
    </p>
  );
}

/** A Cloudflare token and the name to keep it under, checked against the domain. */
function TokenForm({
  domain,
  problem,
  onSaved,
  onCancel,
}: {
  domain: AdminDomain;
  problem: "notCovering" | "savedRefused" | "savedRestricted" | null;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations("onboarding.dns.cloudflare");
  const tOnboarding = useTranslations("onboarding");
  const tErrors = useTranslations("admin.domains.errors");
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [tokens, setTokens] = useState<DnsToken[]>([]);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<"required" | "taken" | null>(null);
  const [token, setToken] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<DomainErrorKey | "empty" | null>(null);

  useEffect(() => {
    adminApi
      .dnsTokens()
      .then((body) => setTokens(Array.isArray(body.data) ? body.data : []))
      // The server still refuses a name already taken.
      .catch(() => {});
  }, []);

  const named = (given: string) =>
    newConnectionName(given, t("defaultName"), tokens.map((saved) => saved.name), tokens.length === 0);
  const nameNeeded = "problem" in named("");

  function refuseName(reason: "required" | "taken") {
    setNameError(reason);
    nameInput.current?.focus();
  }

  async function check() {
    if (checking) return;
    const secret = token.trim();
    if (secret.length < 8) {
      setError("empty");
      input.current?.focus();
      return;
    }
    const chosen = named(name);
    if ("problem" in chosen) return refuseName(chosen.problem);
    setChecking(true);
    setError(null);
    try {
      await adminApi.addDnsToken(domain.id, { name: chosen.name, token: secret });
      setToken("");
      onSaved();
    } catch (failure) {
      setChecking(false);
      const key = errorKey(failure);
      if (key === "DNS_TOKEN_NAME_TAKEN") return refuseName("taken");
      setError(key);
    }
  }

  return (
    <form
      noValidate
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        void check();
      }}
    >
      {problem ? (
        <p role="status" className="rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
          {t(problem, { domain: domain.name })}
        </p>
      ) : null}
      <div className="flex flex-col items-start gap-2">
        <Button variant="outline" asChild>
          <a href={CREATE_DNS_TOKEN_URL} target="_blank" rel="noopener noreferrer">
            {t("create")}
            <ExternalLink aria-hidden="true" />
            <span className="sr-only">{tOnboarding("opensNewTab")}</span>
          </a>
        </Button>
        <p className="text-sm text-muted-foreground">{t("createHint")}</p>
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor={id}>{t("label")}</Label>
        <Input
          ref={input}
          id={id}
          type="password"
          value={token}
          autoComplete="off"
          spellCheck={false}
          readOnly={checking}
          required
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error ${id}-kept` : `${id}-kept`}
          onChange={(event) => {
            setToken(event.target.value);
            setError(null);
          }}
        />
        {error ? (
          <p id={`${id}-error`} role="alert" className="text-sm text-destructive">
            {error === "empty" ? t("empty") : tErrors(error)}
          </p>
        ) : null}
        <p id={`${id}-kept`} className="text-sm text-muted-foreground">
          {t("kept")}
        </p>
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor={`${id}-name`}>{t("name")}</Label>
        <Input
          ref={nameInput}
          id={`${id}-name`}
          value={name}
          maxLength={80}
          placeholder={t("namePlaceholder")}
          autoComplete="off"
          readOnly={checking}
          required={nameNeeded}
          aria-invalid={nameError ? true : undefined}
          aria-describedby={`${id}-name-note`}
          onChange={(event) => {
            setName(event.target.value);
            setNameError(null);
          }}
        />
        {nameError ? (
          <p id={`${id}-name-note`} role="alert" className="text-sm text-destructive">
            {nameError === "taken" ? t("nameTaken") : t("nameRequired")}
          </p>
        ) : (
          <p id={`${id}-name-note`} className="text-sm text-muted-foreground">
            {nameNeeded ? t("nameHint") : t("nameOptional")}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={checking} onClick={onCancel}>
          {t("cancel")}
        </Button>
        <Button type="submit" disabled={checking}>
          {checking ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
          {checking ? t("checking") : t("check")}
        </Button>
      </DialogFooter>
    </form>
  );
}
