"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { ExternalLink, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { adminApi, AdminApiError, type AdminDomain } from "@/components/admin/admin-api";
import { domainErrorKey } from "@/components/admin/domain-errors";
import { ProviderChoices } from "@/components/onboarding/steps/provider-choices";
import { StepFrame, type StepProps } from "@/components/onboarding/steps/step-frame";
import { SOURCE_URL } from "@/platform/config/version";
import {
  choicesUsable,
  connectedChoices,
  isDomainName,
  normalizeDomainName,
  SUGGESTED_CHOICES,
  type OnboardingChoices,
} from "@/modules/onboarding/domain/onboarding";

/** The restore guide in the public repository, for people moving an install. */
export const RESTORE_DOCS_URL = `${SOURCE_URL}/blob/main/docs/backups.md`;

/**
 * The first step: the domain, and who receives and sends its mail. What the
 * owner chose before comes first, then the providers already connected, then
 * the simplest that works on this install as it is. The domain is added here
 * with no provider yet; the next step connects the chosen ones to it.
 */
export function DomainStep({ view, busy, headingRef, watch, save, onNext, onBack, onFinishLater }: StepProps) {
  const t = useTranslations("onboarding");
  const tErrors = useTranslations("admin.domains.errors");
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  /** The name is checked once the owner leaves the field or goes on. */
  const [checked, setChecked] = useState(false);
  const [adding, setAdding] = useState(false);
  const [archiveExists, setArchiveExists] = useState(false);
  const { choices, setChoices, fromConnected } = useChoices(view);
  const { domain } = watch;
  const existing = (watch.domains ?? []).filter((entry) => entry.lifecycle === "ACTIVE");
  const disabled = busy || adding;
  const typed = normalizeDomainName(name);
  const problem = domain || isDomainName(name) ? null : typed ? "invalid" : "empty";
  const error = checked ? problem : null;
  const nothing = choices?.receiving === "none" && choices.sending === "none";

  async function goOn(fresh = false) {
    if (disabled || !choices || !choicesUsable(choices)) return;
    if (domain) return onNext({ choices });
    if (problem) {
      setChecked(true);
      input.current?.focus();
      return;
    }
    // Added before but never given a provider: go on with that one.
    const bare = existing.find((entry) => entry.name === typed && !entry.receiving && !entry.sending);
    if (bare) return onNext({ domainId: bare.id, choices });
    setAdding(true);
    try {
      const created = await adminApi.addDomain({
        domain: typed,
        receiving: null,
        sending: null,
        providersLater: true,
        ...(fresh ? { fresh: true } : {}),
      });
      setArchiveExists(false);
      await watch.reload();
      await onNext({ domainId: created.data.id, choices });
    } catch (failure) {
      if (failure instanceof AdminApiError && failure.code === "DOMAIN_ARCHIVE_EXISTS") setArchiveExists(true);
      else {
        toast.error(
          tErrors(
            domainErrorKey(failure instanceof AdminApiError ? { code: failure.code, status: failure.status } : {}),
          ),
        );
      }
    } finally {
      setAdding(false);
    }
  }

  /** A domain added before: one with providers goes straight to its records. */
  async function use(entry: AdminDomain) {
    if (entry.receiving || entry.sending) {
      const uses = { receiving: entry.receiving?.provider ?? "none", sending: entry.sending?.provider ?? "none" } as const;
      await save({ domainId: entry.id, choices: uses, complete: "domain", step: "connect" });
    }
    else await save({ domainId: entry.id });
  }

  async function another() {
    setName("");
    setChecked(false);
    await save({ domainId: null });
    headingRef.current?.focus();
  }

  return (
    <StepFrame
      title={t("domain.title")}
      description={t("domain.body")}
      headingRef={headingRef}
      busy={disabled}
      onBack={onBack}
      onFinishLater={onFinishLater}
      primary={{ label: t("next"), disabled: choices === null || nothing, onClick: () => void goOn() }}
      note={<RestoreNote />}
    >
      {watch.domains === null && !watch.failed ? (
        <Skeleton className="h-20" />
      ) : (
        <form
          noValidate
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void goOn();
          }}
        >
          <Label htmlFor="onboarding-domain">{t("domain.label")}</Label>
          <Input
            ref={input}
            id="onboarding-domain"
            value={domain ? domain.name : name}
            readOnly={domain !== null}
            onChange={(event) => {
              setName(event.target.value);
              setArchiveExists(false);
            }}
            onBlur={() => typed && setChecked(true)}
            placeholder={t("domain.placeholder")}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            inputMode="url"
            className="h-12 rounded-xl px-4 read-only:bg-muted md:text-base"
            aria-invalid={error ? true : undefined}
            aria-describedby="onboarding-domain-hint"
            disabled={disabled}
          />
          <p
            id="onboarding-domain-hint"
            className={error ? "text-sm text-destructive" : "text-sm text-muted-foreground"}
          >
            {t(`domain.${error ?? "hint"}`)}
          </p>
          {domain ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-fit"
              disabled={disabled}
              onClick={() => void another()}
            >
              {t("domain.another")}
            </Button>
          ) : null}
        </form>
      )}
      {archiveExists ? (
        <div className="flex flex-col gap-2 rounded-xl border border-warning/40 bg-warning/5 p-3 text-sm" role="alert">
          <p>{t("domain.archiveExists", { domain: typed })}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => router.push("/admin/domains")}>
              <RotateCcw />
              {t("domain.restoreArchive")}
            </Button>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => void goOn(true)}>
              {t("domain.startFresh")}
            </Button>
          </div>
        </div>
      ) : null}
      {!domain && existing.length > 0 ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-muted-foreground">{t("domain.useExisting")}</p>
          <div className="flex flex-wrap gap-2">
            {existing.map((entry) => (
              <Button key={entry.id} variant="outline" size="sm" disabled={disabled} onClick={() => void use(entry)}>
                {t("domain.use", { domain: entry.name })}
              </Button>
            ))}
          </div>
        </div>
      ) : null}
      <div className="flex flex-col gap-4 border-t pt-6">
        {choices === null ? (
          <Skeleton className="h-80" />
        ) : (
          <>
            {fromConnected ? <p className="text-sm text-muted-foreground">{t("providers.fromConnected")}</p> : null}
            <div className="grid gap-x-6 gap-y-8 md:grid-cols-2">
              <ProviderChoices
                way="receiving"
                value={choices.receiving}
                disabled={disabled}
                onChange={(receiving) => setChoices({ ...choices, receiving })}
              />
              <ProviderChoices
                way="sending"
                value={choices.sending}
                disabled={disabled}
                onChange={(sending) => setChoices({ ...choices, sending })}
              />
            </div>
            {nothing ? (
              <p role="status" className="text-sm text-warning">
                {t("providers.nothingChosen")}
              </p>
            ) : null}
          </>
        )}
      </div>
    </StepFrame>
  );
}

/** The providers picked, starting from the best guess; null until it is known. */
function useChoices(view: StepProps["view"]) {
  const [choices, setChoices] = useState<OnboardingChoices | null>(() =>
    choicesUsable(view.choices) ? view.choices : null,
  );
  const [fromConnected, setFromConnected] = useState(false);

  useEffect(() => {
    if (choices) return;
    let current = true;
    adminApi
      .providers()
      .then((body) => {
        if (!current) return;
        const connected = connectedChoices(Array.isArray(body.data) ? body.data : []);
        setFromConnected(connected !== null);
        setChoices(connected ?? SUGGESTED_CHOICES);
      })
      .catch(() => current && setChoices(SUGGESTED_CHOICES));
    return () => {
      current = false;
    };
  }, [choices]);

  return { choices, setChoices, fromConnected };
}

/** The way out for someone moving an install: restore it instead. */
function RestoreNote() {
  const t = useTranslations("onboarding");
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 text-sm text-muted-foreground">
      {t("domain.moving")}
      <a
        href={RESTORE_DOCS_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 py-1 font-medium text-foreground underline underline-offset-4"
      >
        {t("domain.movingLink")}
        <ExternalLink className="size-3.5" aria-hidden="true" />
        <span className="sr-only">{t("opensNewTab")}</span>
      </a>
    </p>
  );
}
