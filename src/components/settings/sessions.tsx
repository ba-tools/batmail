"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { Monitor } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useMailDates } from "@/components/mail/mail-format";
import { SettingsSection } from "@/components/settings/settings-section";
import { apiFetch } from "@/platform/http/client-fetch";

type SignedInDevice = {
  id: string;
  deviceLabel: string;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
};

/** Settings → Sessions: this device, the other signed-in devices, and signing them out. */
export function SessionsSection() {
  const t = useTranslations("admin.settings.sessions");
  const { fullTime } = useMailDates();
  const [devices, setDevices] = useState<SignedInDevice[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const othersHeading = useId();

  const load = useCallback(async () => {
    try {
      const response = await apiFetch("/api/session", { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const body = (await response.json()) as { data?: SignedInDevice[] };
      setDevices(Array.isArray(body.data) ? body.data : []);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    const initial = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(initial);
  }, [load]);

  async function signOutOthers() {
    setBusy(true);
    const response = await apiFetch("/api/session/others", { method: "DELETE" }).catch(() => null);
    setBusy(false);
    if (!response?.ok) {
      toast.error(t("othersFailed"));
      return;
    }
    toast.success(t("othersDone"));
    await load();
  }

  async function signOutOne(device: SignedInDevice) {
    setBusy(true);
    const response = await apiFetch(`/api/session/${encodeURIComponent(device.id)}`, {
      method: "DELETE",
    }).catch(() => null);
    setBusy(false);
    // Already signed out elsewhere counts as done.
    if (!response || (!response.ok && response.status !== 404)) {
      toast.error(t("oneFailed"));
      return;
    }
    toast.success(t("oneDone", { device: device.deviceLabel }));
    await load();
  }

  const current = devices?.find((device) => device.current) ?? null;
  const others = devices?.filter((device) => !device.current) ?? [];

  return (
    <SettingsSection title={t("title")} description={t("description")}>
      {devices === null && !failed ? (
        <div role="status" aria-label={t("loading")} className="flex flex-col gap-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : failed ? (
        <div className="flex flex-wrap items-center gap-3 text-sm" role="alert">
          <span className="flex-1">{t("loadFailed")}</span>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            {t("retry")}
          </Button>
        </div>
      ) : (
        <>
          {current && (
            <div className="flex flex-col gap-2">
              <h3 className="text-sm font-medium">{t("thisDevice")}</h3>
              <DeviceRow device={current} lastSeen={t("signedInSince", { date: fullTime(current.createdAt) })}>
                <Badge variant="secondary">{t("thisDeviceBadge")}</Badge>
              </DeviceRow>
            </div>
          )}
          <div className="flex flex-col gap-2">
            <h3 className="text-sm font-medium" id={othersHeading}>
              {t("otherDevices")}
            </h3>
            {others.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("noOthers")}</p>
            ) : (
              <ul aria-labelledby={othersHeading} className="flex flex-col divide-y rounded-md border">
                {others.map((device) => (
                  <li key={device.id}>
                    <DeviceRow device={device} lastSeen={t("lastSeen", { date: fullTime(device.lastSeenAt) })}>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        aria-label={t("signOutOneLabel", { device: device.deviceLabel })}
                        onClick={() => void signOutOne(device)}
                      >
                        {t("signOutOne")}
                      </Button>
                    </DeviceRow>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
      <p className="text-sm text-muted-foreground">{t("keyChangeBody")}</p>
      <div className="flex flex-wrap items-center gap-3 border-t pt-4">
        <p className="min-w-[14rem] flex-1 text-sm">{t("othersBody")}</p>
        <Button variant="outline" disabled={busy || others.length === 0} onClick={() => void signOutOthers()}>
          {t("others")}
        </Button>
      </div>
    </SettingsSection>
  );
}

function DeviceRow({
  device,
  lastSeen,
  children,
}: {
  device: SignedInDevice;
  lastSeen: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
      <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium">{device.deviceLabel}</span>
        <span className="text-xs text-muted-foreground">{lastSeen}</span>
      </div>
      {children}
    </div>
  );
}
