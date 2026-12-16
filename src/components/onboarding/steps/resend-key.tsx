"use client";

import { useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { ExternalLink, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { adminApi, AdminApiError, type ProviderConnection } from "@/components/admin/admin-api";
import { providerErrorKey, type ProviderErrorKey } from "@/components/admin/provider-errors";
import { createKeyUrl, newConnectionName } from "@/modules/onboarding/domain/onboarding";

/** Resend's API key and the name to keep it under, checked on the spot. */
export function ResendKeyForm({
  connections,
  disabled,
  onSaved,
  onCancel,
}: {
  connections: ProviderConnection[];
  disabled: boolean;
  onSaved: (connection: ProviderConnection) => void;
  /** Keeps the key already connected. */
  onCancel?: () => void;
}) {
  const t = useTranslations("onboarding.connect.resend");
  const tOnboarding = useTranslations("onboarding");
  const tProviders = useTranslations("admin.providers");
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<"required" | "taken" | null>(null);
  const [key, setKey] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<ProviderErrorKey | "empty" | null>(null);

  const taken = connections.map((connection) => connection.name);
  const first = !connections.some((connection) => connection.provider === "resend");
  // The provider's own name does for a first key.
  const nameNeeded = "problem" in newConnectionName("", tProviders("name.resend"), taken, first);

  function refuseName(problem: "required" | "taken") {
    setNameError(problem);
    nameInput.current?.focus();
  }

  async function check() {
    const secret = key.trim();
    if (checking || disabled) return;
    const chosen = newConnectionName(name, tProviders("name.resend"), taken, first);
    if ("problem" in chosen) return refuseName(chosen.problem);
    if (secret.length < 8) {
      setError("empty");
      input.current?.focus();
      return;
    }
    setChecking(true);
    setError(null);
    try {
      const saved = await adminApi.addProvider({
        provider: "resend",
        name: chosen.name,
        secret,
      });
      setKey("");
      onSaved(saved.data);
    } catch (failure) {
      if (failure instanceof AdminApiError && failure.code === "CONNECTION_NAME_TAKEN") return refuseName("taken");
      setError(
        providerErrorKey(failure instanceof AdminApiError ? { code: failure.code, status: failure.status } : {}),
      );
    } finally {
      setChecking(false);
    }
  }

  const message = (code: NonNullable<typeof error>) => {
    if (code === "empty") return t("empty");
    if (code === "PROVIDER_KEY_INVALID") return t("invalid");
    if (code === "PROVIDER_KEY_PERMISSION_DENIED") return t("restricted");
    return tProviders(`errors.${code}`);
  };

  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void check();
      }}
    >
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
      <div className="flex flex-col gap-2">
        <Label htmlFor={id}>{t("label")}</Label>
        <div className="flex flex-wrap gap-2">
          <Input
            ref={input}
            id={id}
            type="password"
            value={key}
            placeholder={t("placeholder")}
            autoComplete="off"
            spellCheck={false}
            readOnly={checking}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-error ${id}-hint` : `${id}-hint`}
            className="min-w-48 flex-1"
            onChange={(event) => {
              setKey(event.target.value);
              setError(null);
            }}
          />
          <Button type="submit" disabled={checking || disabled}>
            {checking ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
            {checking ? t("checking") : t("check")}
          </Button>
          {onCancel ? (
            <Button type="button" variant="ghost" disabled={checking} onClick={onCancel}>
              {t("keep")}
            </Button>
          ) : null}
        </div>
        {error ? (
          <p id={`${id}-error`} role="alert" className="text-sm text-destructive">
            {message(error)}
          </p>
        ) : null}
        <p id={`${id}-hint`} className="text-sm text-muted-foreground">
          <a
            href={createKeyUrl("resend")}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-4"
          >
            {t("create")}
            <ExternalLink className="size-3.5" aria-hidden="true" />
            <span className="sr-only">{tOnboarding("opensNewTab")}</span>
          </a>{" "}
          {t("permission")}
        </p>
      </div>
    </form>
  );
}
