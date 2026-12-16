"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { adminApi, type TrustedSender } from "@/components/admin/admin-api";
import { SettingsSection } from "@/components/settings/settings-section";
import { subscribe } from "@/platform/live-updates/client";
import type { RemoteContentDefault } from "@/modules/privacy/domain/privacy-settings";
import { apiFetch } from "@/platform/http/client-fetch";

async function readPrivacy(): Promise<RemoteContentDefault> {
  const response = await apiFetch("/api/privacy", { cache: "no-store" });
  if (!response.ok) throw new Error(String(response.status));
  const body = (await response.json()) as { data?: { remoteContent?: RemoteContentDefault } };
  return body.data?.remoteContent === "load" ? "load" : "block";
}

/** Settings → Privacy: the remote-content default and the senders you trust. */
export function PrivacySection() {
  const t = useTranslations("admin.settings.privacy");
  const remoteLabel = useId();
  const [remote, setRemote] = useState<RemoteContentDefault | null>(null);
  const [saving, setSaving] = useState(false);
  const [senders, setSenders] = useState<TrustedSender[] | null>(null);

  const load = useCallback(() => {
    readPrivacy()
      .then(setRemote)
      .catch(() => setRemote((current) => current ?? "block"));
    adminApi
      .trustedSenders()
      .then((body) => setSenders(body.data ?? []))
      .catch(() => setSenders([]));
  }, []);
  useEffect(() => {
    load();
    // Another browser changing the setting shows here too.
    return subscribe((change) => {
      if (change.topic === "settings" || change.topic === null) load();
    });
  }, [load]);

  async function chooseRemote(value: RemoteContentDefault) {
    const before = remote;
    setRemote(value);
    setSaving(true);
    try {
      const response = await apiFetch("/api/privacy", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ remoteContent: value }),
      });
      if (!response.ok) throw new Error(String(response.status));
      toast.success(value === "load" ? t("remoteLoadSaved") : t("remoteBlockSaved"));
    } catch {
      setRemote(before);
      toast.error(t("remoteFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function remove(sender: TrustedSender) {
    try {
      await adminApi.removeTrustedSender(sender.id);
      toast.success(t("removed", { address: sender.address }));
      load();
    } catch {
      toast.error(t("removeFailed"));
    }
  }

  return (
    <SettingsSection title={t("title")} description={t("description")}>
      <div className="flex flex-col gap-2">
        <span className="text-sm font-medium" id={remoteLabel}>
          {t("remoteTitle")}
        </span>
        <ToggleGroup
          type="single"
          variant="outline"
          value={remote ?? ""}
          disabled={remote === null || saving}
          onValueChange={(value) => {
            if ((value === "block" || value === "load") && value !== remote) void chooseRemote(value);
          }}
          aria-labelledby={remoteLabel}
          className="flex-wrap"
        >
          <ToggleGroupItem value="block">{t("remoteBlock")}</ToggleGroupItem>
          <ToggleGroupItem value="load">{t("remoteLoad")}</ToggleGroupItem>
        </ToggleGroup>
        <p className="text-sm text-muted-foreground">
          {remote === "load" ? t("remoteLoadBody") : t("remoteBlockBody")}
        </p>
      </div>
      <h3 className="text-sm font-medium">{t("trustedTitle")}</h3>
      {senders === null ? null : senders.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("noTrusted")}</p>
      ) : (
        <ul className="divide-y rounded-md border" aria-label={t("trustedTitle")}>
          {senders.map((sender) => (
            <li key={sender.id} className="flex items-center gap-3 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{sender.address}</span>
              <Button variant="ghost" size="sm" onClick={() => void remove(sender)}>
                {t("remove")}
                <span className="sr-only"> {sender.address}</span>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}
