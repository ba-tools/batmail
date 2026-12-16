"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { adminApi, AdminApiError, type AdminAddress } from "@/components/admin/admin-api";
import { RichTextEditor } from "@/components/compose/rich-text-editor";
import { useMailboxData } from "@/components/mail/mailbox-data";
import { StepFrame, type StepProps } from "@/components/onboarding/steps/step-frame";
import { addressName } from "@/modules/addresses/domain/address-name";

/**
 * The mailbox: its address on the domain being set up, the name people see
 * and a signature. Coming back to the step, the name and signature can still
 * be changed.
 */
export function AddressStep({ view, busy, headingRef, watch, save, onNext, onBack, onFinishLater }: StepProps) {
  const t = useTranslations("onboarding");
  const { refreshAddresses } = useMailboxData();
  const [addresses, setAddresses] = useState<AdminAddress[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [working, setWorking] = useState(false);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const formId = useId();
  const { domain } = watch;

  const load = useCallback(async () => {
    try {
      const body = await adminApi.addresses();
      setAddresses((Array.isArray(body.data) ? body.data : []).filter((entry) => typeof entry?.id === "string"));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const onDomain = (addresses ?? []).filter((entry) => entry.domainId === domain?.id);
  // One made just now counts even if moving on from it failed.
  const address = onDomain.find((entry) => entry.id === (createdId ?? view.addressId)) ?? null;
  const others = onDomain.filter((entry) => entry.isActive);
  const ready = !failed && addresses !== null && domain !== null;

  return (
    <StepFrame
      title={t("address.title")}
      description={t("address.body")}
      headingRef={headingRef}
      busy={busy || working}
      onBack={onBack}
      onFinishLater={onFinishLater}
      primary={{ label: address ? t("next") : t("address.create"), disabled: !ready, form: formId }}
    >
      {!domain && watch.domains !== null ? (
        <p className="text-sm text-muted-foreground">{t("address.noDomain")}</p>
      ) : failed ? (
        <div className="flex flex-col items-start gap-3 rounded-2xl border bg-card p-5">
          <p className="text-sm">{t("address.loadFailed")}</p>
          <Button variant="outline" onClick={() => void load()}>
            {t("retry")}
          </Button>
        </div>
      ) : addresses === null || !domain ? (
        <Skeleton className="h-64" />
      ) : (
        <>
          {domain.verification.status === "VERIFIED" ? null : (
            <p role="status" className="rounded-xl border border-warning/40 bg-warning/5 px-3 py-2 text-sm">
              {t("address.unverified", { domain: domain.name })}
            </p>
          )}
          <MailboxForm
            key={address?.id ?? "new"}
            id={formId}
            domain={domain.name}
            address={address}
            disabled={busy || working}
            onWorking={setWorking}
            onSaved={async (saved) => {
              refreshAddresses();
              setAddresses((current) => [...(current ?? []).filter((entry) => entry.id !== saved.id), saved]);
              setCreatedId(saved.id);
              await onNext({ addressId: saved.id });
            }}
          />
          {!address && others.length > 0 ? (
            <div className="flex flex-col gap-2">
              <p className="text-sm text-muted-foreground">{t("address.useExisting")}</p>
              <div className="flex flex-wrap gap-2">
                {others.map((entry) => (
                  <Button
                    key={entry.id}
                    variant="outline"
                    size="sm"
                    disabled={busy || working}
                    onClick={() => void save({ addressId: entry.id })}
                  >
                    {t("address.use", { address: entry.emailAddress })}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
        </>
      )}
    </StepFrame>
  );
}

/** A new mailbox's fields, or the name and signature of the one made here. */
function MailboxForm({
  id,
  domain,
  address,
  disabled,
  onWorking,
  onSaved,
}: {
  id: string;
  domain: string;
  address: AdminAddress | null;
  disabled: boolean;
  onWorking: (working: boolean) => void;
  onSaved: (address: AdminAddress) => Promise<void>;
}) {
  const t = useTranslations("onboarding.address");
  const nameInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState(address?.displayName ?? "");
  const [signature, setSignature] = useState(address?.signatureHtml ?? "");
  const [error, setError] = useState<string | null>(null);

  function refuseName(message: string) {
    setNameError(message);
    nameInput.current?.focus();
  }

  async function submit() {
    if (disabled) return;
    setNameError(null);
    setError(null);
    const shown = displayName.trim();
    const localPart = address ? address.emailAddress.split("@")[0] : addressName(name, domain);
    if (!localPart) return refuseName(t(name.trim() ? "nameInvalid" : "nameRequired"));
    onWorking(true);
    try {
      if (address) {
        const changes = { displayName: shown || localPart, signatureHtml: signature || null };
        if (changes.displayName !== address.displayName || changes.signatureHtml !== (address.signatureHtml ?? null)) {
          await adminApi.updateAddress(address.id, changes);
        }
        await onSaved({ ...address, ...changes });
      } else {
        const created = await adminApi.createAddress({
          name: localPart,
          domain,
          ...(shown ? { displayName: shown } : {}),
          ...(signature ? { signatureHtml: signature } : {}),
        });
        await onSaved(created.data);
      }
    } catch (failure) {
      const { status, code } = failure instanceof AdminApiError ? failure : { status: null, code: null };
      if (status === 409) refuseName(t("taken", { address: `${localPart}@${domain}` }));
      else if (code === "SIGNATURE_TOO_LONG") setError(t("signatureTooLong"));
      else setError(t(address ? "changeFailed" : "createFailed"));
    } finally {
      onWorking(false);
    }
  }

  const optional = <span className="font-normal text-muted-foreground">{t("optional")}</span>;
  return (
    <form
      id={id}
      noValidate
      className="flex flex-col gap-5 rounded-2xl border bg-card p-5"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor={`${id}-email`}>{t("email")}</Label>
        {address ? (
          <Input id={`${id}-email`} value={address.emailAddress} readOnly aria-describedby={`${id}-email-note`} className="bg-muted" />
        ) : (
          <InputGroup className="h-9">
            <InputGroupInput
              ref={nameInput}
              id={`${id}-email`}
              value={name}
              placeholder={t("emailPlaceholder")}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              required
              readOnly={disabled}
              aria-invalid={nameError ? true : undefined}
              aria-describedby={`${id}-domain ${id}-email-note`}
              onChange={(event) => {
                setName(event.target.value);
                setNameError(null);
              }}
            />
            <InputGroupAddon align="inline-end" id={`${id}-domain`} className="max-w-[60%]">
              <span className="truncate">{`@${domain}`}</span>
            </InputGroupAddon>
          </InputGroup>
        )}
        {nameError ? (
          <p id={`${id}-email-note`} role="alert" className="text-sm text-destructive">
            {nameError}
          </p>
        ) : (
          <p id={`${id}-email-note`} className="text-sm text-muted-foreground">
            {t(address ? "emailFixed" : "emailHint")}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor={`${id}-display`} className="gap-1">
          {t("displayName")}
          {optional}
        </Label>
        <Input
          id={`${id}-display`}
          value={displayName}
          maxLength={120}
          placeholder={t("displayNamePlaceholder")}
          autoComplete="off"
          readOnly={disabled}
          aria-describedby={`${id}-display-note`}
          onChange={(event) => setDisplayName(event.target.value)}
        />
        <p id={`${id}-display-note`} className="text-sm text-muted-foreground">
          {t("displayNameHint")}
        </p>
      </div>
      <div className="flex flex-col gap-2">
        <p className="flex items-center gap-1 text-sm leading-none font-medium">
          {t("signature")}
          {optional}
        </p>
        <RichTextEditor value={signature} onChange={setSignature} label={t("signature")} className="h-52 rounded-lg border border-input sm:h-40" />
        <p className="text-sm text-muted-foreground">{t("signatureHint")}</p>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  );
}
