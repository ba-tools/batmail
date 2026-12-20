"use client";

import { useCallback, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { CircleCheck, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { apiFetch } from "@/platform/http/client-fetch";
import { cn } from "@/lib/utils";
import {
  KEEP_COUNT_MAX,
  KEEP_COUNT_MIN,
  type BackupSettingsView,
} from "@/modules/operations/domain/backup-settings";
import { docsUrl, SettingsSection, sizeParts, useSettingsData } from "@/components/settings/settings-section";

type Form = {
  enabled: boolean;
  destination: "FOLDER" | "BUCKET";
  folderPath: string;
  bucketName: string;
  bucketPrefix: string;
  bucketEndpoint: string;
  bucketRegion: string;
  bucketAccessKeyId: string;
  bucketSecretAccessKey: string;
  keepCount: string;
};

function formFrom(view: BackupSettingsView, startWith?: Form["destination"]): Form {
  return {
    enabled: view.enabled,
    destination: startWith ?? view.destination,
    folderPath: view.folderPath ?? "",
    bucketName: view.bucketName ?? "",
    bucketPrefix: view.bucketPrefix ?? "",
    bucketEndpoint: view.bucketEndpoint ?? "",
    bucketRegion: view.bucketRegion ?? "",
    bucketAccessKeyId: view.bucketAccessKeyId ?? "",
    bucketSecretAccessKey: "",
    keepCount: String(view.keepCount),
  };
}

const ERROR_CODES = [
  "FOLDER_NOT_ABSOLUTE",
  "BUCKET_NAME_INVALID",
  "BUCKET_NAME_REQUIRED",
  "BUCKET_PREFIX_INVALID",
  "BUCKET_ENDPOINT_INVALID",
  "BUCKET_SECRET_REQUIRED",
] as const;

const FAILURE_CODES = [
  "BACKUP_DATABASE_MISSING",
  "BACKUP_KEY_INVALID",
  "MAIL_FILE_MISSING",
  "DESTINATION_NOT_WRITABLE",
  "DESTINATION_FULL",
  "DESTINATION_NOT_FOUND",
  "UNREACHABLE",
  "BUCKET_NOT_FOUND",
  "BUCKET_ACCESS_DENIED",
  "BUCKET_SECRET_MISSING",
  "BUCKET_NAME_MISSING",
] as const;

function Field({
  label,
  hint,
  children,
  id,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
  id: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Where backups are kept, in one plain line: a warning while they stay on the
 * machine that runs Batmail, where a lost disk takes them too.
 */
export function BackupsWhere({ view, className }: { view: BackupSettingsView; className?: string }) {
  const t = useTranslations("operations.backups");
  const text =
    view.destination === "FOLDER"
      ? t("whereFolder", { folder: view.folderPath || view.defaultFolder })
      : view.staysHere
        ? t("whereHereBucket", { bucket: view.bucketName ?? "" })
        : t("whereBucket", { bucket: view.bucketName ?? "" });
  return (
    <p
      data-testid="backups-where"
      data-stays-here={view.staysHere}
      className={cn("flex gap-2 text-sm", view.staysHere ? "text-warning" : "text-success", className)}
    >
      {view.staysHere ? (
        <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      ) : (
        <CircleCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      )}
      <span>{text}</span>
    </p>
  );
}

/**
 * The backup choices and their Save button, as in Settings → Backups. The
 * setup's last step shows it too, opened on a bucket.
 */
export function BackupsForm({
  view,
  onSaved,
  startWith,
  actions,
}: {
  view: BackupSettingsView;
  onSaved: (view: BackupSettingsView) => void;
  startWith?: Form["destination"];
  actions?: React.ReactNode;
}) {
  const t = useTranslations("operations.backups");
  const [source, setSource] = useState(view);
  const [form, setForm] = useState<Form>(() => formFrom(view, startWith));
  const [dirty, setDirty] = useState(startWith !== undefined && startWith !== view.destination);
  const [saving, setSaving] = useState(false);
  // New settings from the server replace the form, unless it has changes.
  if (view !== source) {
    setSource(view);
    if (!dirty) setForm(formFrom(view, startWith));
  }
  const base = useId();
  const ids = {
    enabled: `${base}-enabled`,
    folder: `${base}-folder`,
    bucket: `${base}-bucket`,
    prefix: `${base}-prefix`,
    endpoint: `${base}-endpoint`,
    region: `${base}-region`,
    accessKey: `${base}-access-key`,
    secret: `${base}-secret`,
    keep: `${base}-keep`,
    destination: `${base}-destination`,
  };

  const update = (patch: Partial<Form>) => {
    setForm((current) => ({ ...current, ...patch }));
    setDirty(true);
  };

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    try {
      const response = await apiFetch("/api/operations/backups", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          enabled: form.enabled,
          destination: form.destination,
          folderPath: form.folderPath,
          bucketName: form.bucketName,
          bucketPrefix: form.bucketPrefix,
          bucketEndpoint: form.bucketEndpoint,
          bucketRegion: form.bucketRegion,
          bucketAccessKeyId: form.bucketAccessKeyId,
          bucketSecretAccessKey: form.bucketSecretAccessKey,
          keepCount: Number(form.keepCount),
        }),
      });
      const body = (await response.json().catch(() => ({}))) as { data?: BackupSettingsView; code?: string };
      if (!response.ok || !body.data) {
        const code = ERROR_CODES.find((known) => known === body.code);
        toast.error(t("saveFailed", { reason: t(`errors.${code ?? "INVALID_SETTINGS"}`) }));
        return;
      }
      setSource(body.data);
      setForm(formFrom(body.data));
      setDirty(false);
      toast.success(t("saved"));
      onSaved(body.data);
    } catch {
      toast.error(t("saveFailed", { reason: t("errors.INVALID_SETTINGS") }));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void save(event)}>
      <div className="flex items-center gap-3">
        <Switch
          id={ids.enabled}
          checked={form.enabled}
          onCheckedChange={(enabled) => update({ enabled })}
        />
        <Label htmlFor={ids.enabled}>{t("enabled")}</Label>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm font-medium" id={ids.destination}>
          {t("destination")}
        </span>
        <ToggleGroup
          type="single"
          variant="outline"
          value={form.destination}
          onValueChange={(value) => value && update({ destination: value as Form["destination"] })}
          aria-labelledby={ids.destination}
        >
          <ToggleGroupItem value="FOLDER">{t("folder")}</ToggleGroupItem>
          <ToggleGroupItem value="BUCKET">{t("bucket")}</ToggleGroupItem>
        </ToggleGroup>
      </div>

      {form.destination === "FOLDER" ? (
        <Field id={ids.folder} label={t("folderPath")} hint={t("folderHint", { folder: view.defaultFolder })}>
          <Input
            id={ids.folder}
            value={form.folderPath}
            placeholder={view.defaultFolder}
            aria-describedby={`${ids.folder}-hint`}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => update({ folderPath: event.target.value })}
          />
        </Field>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id={ids.bucket} label={t("bucketName")}>
            <Input
              id={ids.bucket}
              value={form.bucketName}
              required
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => update({ bucketName: event.target.value })}
            />
          </Field>
          <Field id={ids.prefix} label={t("bucketPrefix")} hint={t("bucketPrefixHint")}>
            <Input
              id={ids.prefix}
              value={form.bucketPrefix}
              aria-describedby={`${ids.prefix}-hint`}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => update({ bucketPrefix: event.target.value })}
            />
          </Field>
          <div className="sm:col-span-2">
            <Field id={ids.endpoint} label={t("bucketEndpoint")} hint={t("bucketEndpointHint")}>
              <Input
                id={ids.endpoint}
                value={form.bucketEndpoint}
                type="url"
                inputMode="url"
                aria-describedby={`${ids.endpoint}-hint`}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => update({ bucketEndpoint: event.target.value })}
              />
            </Field>
          </div>
          <Field id={ids.region} label={t("bucketRegion")}>
            <Input
              id={ids.region}
              value={form.bucketRegion}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => update({ bucketRegion: event.target.value })}
            />
          </Field>
          <Field id={ids.accessKey} label={t("bucketAccessKeyId")} hint={t("bucketAccessKeyHint")}>
            <Input
              id={ids.accessKey}
              value={form.bucketAccessKeyId}
              aria-describedby={`${ids.accessKey}-hint`}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => update({ bucketAccessKeyId: event.target.value })}
            />
          </Field>
          <div className="sm:col-span-2">
            <Field
              id={ids.secret}
              label={t("bucketSecret")}
              hint={view.bucketSecretStored ? t("bucketSecretStored") : undefined}
            >
              <Input
                id={ids.secret}
                type="password"
                value={form.bucketSecretAccessKey}
                aria-describedby={view.bucketSecretStored ? `${ids.secret}-hint` : undefined}
                autoComplete="new-password"
                onChange={(event) => update({ bucketSecretAccessKey: event.target.value })}
              />
            </Field>
          </div>
        </div>
      )}

      <Field id={ids.keep} label={t("keepCount")} hint={t("keepCountHint")}>
        <Input
          id={ids.keep}
          type="number"
          min={KEEP_COUNT_MIN}
          max={KEEP_COUNT_MAX}
          className="w-28"
          value={form.keepCount}
          aria-describedby={`${ids.keep}-hint`}
          onChange={(event) => update({ keepCount: event.target.value })}
        />
      </Field>

      <div className="flex flex-wrap items-center gap-3 border-t pt-4">
        <Button type="submit" disabled={saving || !dirty}>
          {t("save")}
        </Button>
        {actions}
      </div>
    </form>
  );
}

export function BackupsSection() {
  const t = useTranslations("operations.backups");
  const tSizes = useTranslations("operations.sizes");
  const [view, setView] = useState<BackupSettingsView | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await apiFetch("/api/operations/backups", { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const body = (await response.json()) as { data: BackupSettingsView };
      // Anything else (an older server, a proxy's page) reads as a failed load.
      if (typeof body?.data?.keepCount !== "number") throw new Error("unexpected answer");
      setView(body.data);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useSettingsData(load);

  async function backUpNow() {
    const response = await apiFetch("/api/operations/backups/run", { method: "POST" }).catch(() => null);
    if (!response?.ok) {
      toast.error(t("nowFailed"));
      return;
    }
    const body = (await response.json().catch(() => ({}))) as { data?: { queued?: boolean } };
    if (body.data?.queued) toast.success(t("nowQueued"));
    else toast.message(t("nowBusy"));
    await load();
  }

  const last = view?.last ?? null;
  const size = last?.bytes != null ? sizeParts(last.bytes) : null;
  const failure = FAILURE_CODES.find((code) => code === last?.errorCode) ?? "BACKUP_FAILED";

  return (
    <SettingsSection title={t("title")} description={t("description")} testId="settings-backups">
      {failed && !view ? <p className="text-sm text-muted-foreground">{t("loadFailed")}</p> : null}
      {view ? (
        <>
          <BackupsWhere view={view} />
          <div aria-live="polite" className="flex flex-col gap-1 rounded-md bg-muted/50 px-3 py-2 text-sm">
            {view.running ? (
              <p>{t("running")}</p>
            ) : last?.result === "SUCCEEDED" && last.finishedAt ? (
              <>
                <p>
                  {t("lastOk", {
                    date: new Date(last.finishedAt).toLocaleString(),
                    size: size ? tSizes(size.key, { size: size.size }) : "",
                  })}
                </p>
                {last.fileName ? (
                  <p className="break-all text-xs text-muted-foreground">{t("lastFile", { file: last.fileName })}</p>
                ) : null}
              </>
            ) : last?.result === "FAILED" && last.finishedAt ? (
              <p className="text-destructive">
                {t("lastFailed", {
                  date: new Date(last.finishedAt).toLocaleString(),
                  reason: t(`failures.${failure}`),
                })}
              </p>
            ) : (
              <p>{t("never")}</p>
            )}
            {!view.enabled ? <p className="text-muted-foreground">{t("off")}</p> : null}
          </div>

          <BackupsForm
            view={view}
            onSaved={setView}
            actions={
              <>
                <Button type="button" variant="outline" disabled={view.running} onClick={() => void backUpNow()}>
                  {t("now")}
                </Button>
                <a
                  href={docsUrl("backups.md")}
                  className="text-sm underline-offset-4 hover:underline"
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {t("restoreHelp")}
                </a>
              </>
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
