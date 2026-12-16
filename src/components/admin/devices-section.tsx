"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { BellRing, Download, HardDriveDownload, RefreshCw, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { ConfirmPermanentDialog } from "@/components/mail/confirm-dialog";
import { useMailDates } from "@/components/mail/mail-format";
import { isOfflineMailEnabled, setOfflineMailEnabled } from "@/lib/offline-vault";
import { hasInstallPrompt, isInstalledApp, promptInstall } from "@/lib/pwa-install";
import {
  currentSubscription,
  defaultDeviceName,
  needsHomeScreenFirst,
  pushSupported,
  rememberDeviceId,
  rememberedDeviceId,
  subscribe,
} from "@/lib/push-client";
import { apiFetch } from "@/platform/http/client-fetch";
import { SettingsSection } from "@/components/settings/settings-section";

type Device = {
  id: string;
  name: string;
  enabled: boolean;
  contentMode: "SENDER_AND_SUBJECT" | "NO_CONTENT";
  lastSeenAt: string;
};

async function api<T>(input: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(input, {
    ...init,
    cache: "no-store",
    headers: init?.body ? { "Content-Type": "application/json" } : undefined,
  });
  if (!response.ok) throw new Error(String(response.status));
  return (await response.json()) as T;
}

/** Settings → Devices and notifications. */
export function DevicesSection() {
  const t = useTranslations("admin.settings.devices");
  const { fullTime } = useMailDates();
  const nameId = useId();
  const offlineId = useId();
  const [push, setPush] = useState<{ enabled: boolean; publicKey: string | null } | null>(null);
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [thisDevice, setThisDevice] = useState<string | null>(null);
  const [environment, setEnvironment] = useState({
    supported: true,
    homeScreenFirst: false,
    permission: "default" as NotificationPermission | "unsupported",
    canInstall: false,
    installed: false,
  });
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  // null until this device has said which it is.
  const [offlineMail, setOfflineMail] = useState<boolean | null>(null);
  const [savingOffline, setSavingOffline] = useState(false);
  const [updateReady, setUpdateReady] = useState(false);
  const [removing, setRemoving] = useState<Device | null>(null);

  const load = useCallback(() => {
    api<{ data: Device[] }>("/api/devices")
      .then((body) => setDevices(body.data))
      .catch(() => setDevices([]));
  }, []);

  useEffect(() => {
    const { browser, platform } = defaultDeviceName();
    // The browser decides these; they can only be read once it runs.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setName(platform ? t("defaultName", { browser, platform }) : browser);
    setThisDevice(rememberedDeviceId());
    setEnvironment({
      supported: pushSupported(),
      homeScreenFirst: needsHomeScreenFirst(),
      permission: typeof Notification === "undefined" ? "unsupported" : Notification.permission,
      canInstall: hasInstallPrompt(),
      installed: isInstalledApp(),
    });
    void isOfflineMailEnabled().then(setOfflineMail).catch(() => setOfflineMail(false));
    api<{ enabled: boolean; publicKey: string | null }>("/api/push/config")
      .then(setPush)
      .catch(() => setPush({ enabled: false, publicKey: null }));
    load();
    const onInstall = () => setEnvironment((current) => ({ ...current, canInstall: true }));
    const onInstalled = () => setEnvironment((current) => ({ ...current, canInstall: false, installed: true }));
    const onUpdate = () => setUpdateReady(true);
    window.addEventListener("batmail:install-available", onInstall);
    window.addEventListener("appinstalled", onInstalled);
    window.addEventListener("batmail:update-available", onUpdate);
    return () => {
      window.removeEventListener("batmail:install-available", onInstall);
      window.removeEventListener("appinstalled", onInstalled);
      window.removeEventListener("batmail:update-available", onUpdate);
    };
  }, [load, t]);

  async function turnOn() {
    if (!push?.publicKey) return;
    setBusy(true);
    try {
      // Asked only now, after the tap.
      const permission = await Notification.requestPermission();
      setEnvironment((current) => ({ ...current, permission }));
      if (permission !== "granted") {
        toast.error(t("blocked"));
        return;
      }
      const subscription = (await currentSubscription()) ?? (await subscribe(push.publicKey));
      const body = await api<{ data: { id: string } }>("/api/devices", {
        method: "POST",
        body: JSON.stringify({ name: name.trim() || t("fallbackName"), subscription: subscription.toJSON() }),
      });
      rememberDeviceId(body.data.id);
      setThisDevice(body.data.id);
      toast.success(t("turnedOn"));
      load();
    } catch {
      toast.error(t("turnOnFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function changeOfflineMail(enabled: boolean) {
    if (savingOffline) return;
    setSavingOffline(true);
    try {
      await setOfflineMailEnabled(enabled);
      // Shown only once it's done: off means nothing is left on this device.
      setOfflineMail(enabled);
    } catch {
      toast.error(t("changeFailed"));
    } finally {
      setSavingOffline(false);
    }
  }

  async function change(device: Device, changes: Partial<Pick<Device, "enabled" | "contentMode">>) {
    setDevices((current) => current?.map((entry) => (entry.id === device.id ? { ...entry, ...changes } : entry)) ?? null);
    try {
      await api(`/api/devices/${encodeURIComponent(device.id)}`, {
        method: "PATCH",
        body: JSON.stringify(changes),
      });
    } catch {
      toast.error(t("changeFailed"));
      load();
    }
  }

  async function remove(device: Device) {
    setRemoving(null);
    try {
      await api(`/api/devices/${encodeURIComponent(device.id)}`, { method: "DELETE" });
      if (device.id === thisDevice) {
        rememberDeviceId(null);
        setThisDevice(null);
        const subscription = await currentSubscription().catch(() => null);
        await subscription?.unsubscribe().catch(() => false);
      }
      toast.success(t("removed", { name: device.name }));
      load();
    } catch {
      toast.error(t("changeFailed"));
    }
  }

  const registered = thisDevice !== null && devices?.some((device) => device.id === thisDevice);

  return (
    <SettingsSection title={t("title")} description={t("description")}>
      <div className="flex flex-col gap-3 rounded-md bg-muted/50 p-3">
        <h3 className="flex items-center gap-2 text-sm font-medium">
          <BellRing className="size-4" aria-hidden="true" />
          {t("thisDevice")}
        </h3>
        {environment.homeScreenFirst ? (
          // First: iPhone and iPad browsers hide the push APIs until the app
          // is on the Home Screen, so they would otherwise look unsupported.
          <p className="text-sm">{t("homeScreenFirst")}</p>
        ) : !environment.supported ? (
          <p className="text-sm text-muted-foreground">{t("unsupported")}</p>
        ) : push && !push.enabled ? (
          <p className="text-sm text-muted-foreground">{t("serverOff")}</p>
        ) : environment.permission === "denied" ? (
          <p className="text-sm text-muted-foreground">{t("blockedInBrowser")}</p>
        ) : registered ? (
          <p className="text-sm">{t("onHere")}</p>
        ) : (
          <div className="flex flex-wrap items-end gap-2">
            <div className="grid min-w-[12rem] flex-1 gap-1.5">
              <Label htmlFor={nameId}>{t("nameLabel")}</Label>
              <Input id={nameId} value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
            </div>
            <Button onClick={() => void turnOn()} disabled={busy || !push?.publicKey}>
              {t("turnOn")}
            </Button>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3 border-t pt-3">
          <HardDriveDownload className="size-4 text-muted-foreground" aria-hidden="true" />
          <div className="min-w-[12rem] flex-1">
            <label htmlFor={offlineId} className="text-sm font-medium">
              {t("offlineTitle")}
            </label>
            <p className="text-xs text-muted-foreground">{t("offlineBody")}</p>
          </div>
          <Switch
            id={offlineId}
            checked={offlineMail === true}
            disabled={offlineMail === null}
            aria-busy={savingOffline || undefined}
            onCheckedChange={(checked) => void changeOfflineMail(checked)}
          />
        </div>
        {/* iPhone and iPad: the Home Screen step above is the way to install. */}
        {!environment.homeScreenFirst && (
          <div className="flex flex-wrap items-center gap-3 border-t pt-3">
            <Download className="size-4 text-muted-foreground" aria-hidden="true" />
            <p className="min-w-[12rem] flex-1 text-sm text-muted-foreground">
              {environment.installed
                ? t("installed")
                : environment.canInstall
                  ? t("installReady")
                  : t("installHint")}
            </p>
            {!environment.installed && environment.canInstall && (
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  await promptInstall();
                  setEnvironment((current) => ({ ...current, canInstall: hasInstallPrompt() }));
                }}
              >
                {t("install")}
              </Button>
            )}
          </div>
        )}
        <div className="flex flex-wrap gap-2 empty:hidden">
          {updateReady && (
            <Button variant="outline" size="sm" onClick={() => window.dispatchEvent(new Event("batmail:apply-update"))}>
              <RefreshCw />
              {t("update")}
            </Button>
          )}
        </div>
      </div>

      {devices && devices.length > 0 && (
        <ul className="flex flex-col divide-y overflow-hidden rounded-xl border" aria-label={t("listLabel")}>
          {devices.map((device) => (
            <li key={device.id} className="flex flex-col gap-3 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Smartphone className="size-4 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate font-medium">{device.name}</span>
                {device.id === thisDevice && <Badge variant="secondary">{t("thisDeviceBadge")}</Badge>}
                <span className="text-xs text-muted-foreground">
                  {t("lastSeen", { time: fullTime(device.lastSeenAt) })}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2 text-sm">
                  <Switch
                    checked={device.enabled}
                    onCheckedChange={(enabled) => void change(device, { enabled })}
                    aria-label={t("notificationsFor", { name: device.name })}
                  />
                  {t("notifications")}
                </label>
                <Select
                  value={device.contentMode}
                  onValueChange={(contentMode) =>
                    void change(device, { contentMode: contentMode as Device["contentMode"] })
                  }
                >
                  <SelectTrigger className="w-auto min-w-[12rem]" aria-label={t("contentFor", { name: device.name })}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="SENDER_AND_SUBJECT">{t("content.SENDER_AND_SUBJECT")}</SelectItem>
                    <SelectItem value="NO_CONTENT">{t("content.NO_CONTENT")}</SelectItem>
                  </SelectContent>
                </Select>
                <Button variant="ghost" size="sm" className="ms-auto text-destructive" onClick={() => setRemoving(device)}>
                  {t("remove")}
                  <span className="sr-only"> {device.name}</span>
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <ConfirmPermanentDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={t("removeTitle", { name: removing?.name ?? "" })}
        description={t("removeBody")}
        confirmLabel={t("remove")}
        onConfirm={() => removing && void remove(removing)}
      />
    </SettingsSection>
  );
}
