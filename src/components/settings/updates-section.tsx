"use client";

import { useCallback, useState } from "react";
import { useTranslations } from "next-intl";
import { apiFetch } from "@/platform/http/client-fetch";
import { docsUrl, SettingsSection, useSettingsData } from "@/components/settings/settings-section";

type UpdateStatus = {
  enabled: boolean;
  currentVersion: string;
  checkedAt: string | null;
  errorCode: string | null;
  latest: { version: string; url: string; publishedAt: string | null } | null;
  newer: boolean;
};

const linkClass = "text-sm font-medium underline-offset-4 hover:underline";

export function UpdatesSection() {
  const t = useTranslations("operations.updates");
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await apiFetch("/api/operations/updates", { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const data = ((await response.json()) as { data: UpdateStatus }).data;
      if (typeof data?.currentVersion !== "string") throw new Error("unexpected answer");
      setStatus(data);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useSettingsData(load);

  return (
    <SettingsSection title={t("title")} description={t("description")} testId="settings-updates">
      {failed && !status ? <p className="text-sm text-muted-foreground">{t("loadFailed")}</p> : null}
      {status ? (
        <div className="flex flex-col gap-2 text-sm" aria-live="polite">
          <p>{t("current", { version: status.currentVersion })}</p>
          {!status.enabled ? (
            <p className="text-muted-foreground">{t("off")}</p>
          ) : status.newer && status.latest ? (
            <div className="flex flex-col gap-2 rounded-md border border-primary/40 bg-primary/5 px-3 py-2">
              <p className="font-medium">{t("newer", { version: status.latest.version })}</p>
              <div className="flex flex-wrap gap-4">
                <a href={status.latest.url} className={linkClass} rel="noopener noreferrer" target="_blank">
                  {t("notes")}
                </a>
                <a href={docsUrl("updates.md")} className={linkClass} rel="noopener noreferrer" target="_blank">
                  {t("how")}
                </a>
              </div>
            </div>
          ) : status.errorCode && status.checkedAt ? (
            <p className="text-muted-foreground">{t("failed", { date: new Date(status.checkedAt).toLocaleString() })}</p>
          ) : status.checkedAt ? (
            <p className="text-muted-foreground">{t("latest", { date: new Date(status.checkedAt).toLocaleString() })}</p>
          ) : (
            <p className="text-muted-foreground">{t("notChecked")}</p>
          )}
        </div>
      ) : null}
    </SettingsSection>
  );
}
