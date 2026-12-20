"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { BellRing, CircleCheck, DatabaseBackup, Download } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { BackupsForm, BackupsWhere } from "@/components/settings/backups-section";
import { hasInstallPrompt, promptInstall } from "@/lib/pwa-install";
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
import type { BackupSettingsView } from "@/modules/operations/domain/backup-settings";

type Environment = {
  supported: boolean;
  homeScreenFirst: boolean;
  permission: NotificationPermission | "unsupported";
  canInstall: boolean;
  installed: boolean;
  onHere: boolean;
};

/**
 * Make it yours: what follows a finished setup, and no step of it. All
 * optional: notifications on this device, the installed app, and where
 * scheduled backups go. Then the inbox.
 */
export function MakeItYours() {
  const t = useTranslations("onboarding");
  const tDevices = useTranslations("admin.settings.devices");
  const heading = useRef<HTMLHeadingElement>(null);
  const [push, setPush] = useState<{ enabled: boolean; publicKey: string | null } | null>(null);
  const [turningOn, setTurningOn] = useState(false);
  const [environment, setEnvironment] = useState<Environment>({
    supported: true,
    homeScreenFirst: false,
    permission: "default",
    canInstall: false,
    installed: false,
    onHere: false,
  });

  // It takes the last step's place, so a screen reader reads it.
  useEffect(() => heading.current?.focus(), []);

  useEffect(() => {
    // The browser decides these; they can only be read once it runs.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setEnvironment({
      supported: pushSupported(),
      homeScreenFirst: needsHomeScreenFirst(),
      permission: typeof Notification === "undefined" ? "unsupported" : Notification.permission,
      canInstall: hasInstallPrompt(),
      installed: window.matchMedia("(display-mode: standalone)").matches,
      onHere: rememberedDeviceId() !== null && typeof Notification !== "undefined" && Notification.permission === "granted",
    });
    apiFetch("/api/push/config", { cache: "no-store" })
      .then(async (response) => (response.ok ? ((await response.json()) as { enabled: boolean; publicKey: string | null }) : null))
      .then((config) => setPush(config && typeof config.enabled === "boolean" ? config : { enabled: false, publicKey: null }))
      .catch(() => setPush({ enabled: false, publicKey: null }));
    const onInstall = () => setEnvironment((current) => ({ ...current, canInstall: true }));
    window.addEventListener("batmail:install-available", onInstall);
    return () => window.removeEventListener("batmail:install-available", onInstall);
  }, []);

  async function turnOn() {
    if (!push?.publicKey) return;
    setTurningOn(true);
    try {
      // Asked only now, after the tap.
      const permission = await Notification.requestPermission();
      setEnvironment((current) => ({ ...current, permission }));
      if (permission !== "granted") {
        toast.error(tDevices("blocked"));
        return;
      }
      const subscription = (await currentSubscription()) ?? (await subscribe(push.publicKey));
      const { browser, platform } = defaultDeviceName();
      const response = await apiFetch("/api/devices", {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: platform ? tDevices("defaultName", { browser, platform }) : browser || tDevices("fallbackName"),
          subscription: subscription.toJSON(),
        }),
      });
      if (!response.ok) throw new Error(String(response.status));
      const body = (await response.json()) as { data: { id: string } };
      rememberDeviceId(body.data.id);
      setEnvironment((current) => ({ ...current, onHere: true }));
      toast.success(tDevices("turnedOn"));
    } catch {
      toast.error(tDevices("turnOnFailed"));
    } finally {
      setTurningOn(false);
    }
  }

  const notifyNote = !environment.supported
    ? environment.homeScreenFirst
      ? tDevices("homeScreenFirst")
      : tDevices("unsupported")
    : environment.homeScreenFirst
      ? tDevices("homeScreenFirst")
      : push && !push.enabled
        ? tDevices("serverOff")
        : environment.permission === "denied"
          ? tDevices("blockedInBrowser")
          : null;

  return (
    <section className="flex min-w-0 animate-pane-in flex-col gap-6" aria-labelledby="make-it-yours-heading">
      <header className="flex flex-col items-center gap-2 text-center">
        <h1 id="make-it-yours-heading" ref={heading} tabIndex={-1} className="text-display font-semibold outline-none">
          {t("personalize.title")}
        </h1>
        <p className="max-w-2xl text-sm text-balance text-muted-foreground">{t("personalize.body")}</p>
      </header>
      <ul className="grid gap-3 lg:grid-cols-3">
        <li className="flex flex-col gap-2 rounded-2xl border bg-card p-5">
          <h2 className="flex items-center gap-2 font-medium">
            <BellRing className="size-4 text-muted-foreground" aria-hidden="true" />
            {t("personalize.notifyTitle")}
          </h2>
          <p className="text-sm text-muted-foreground">{t("personalize.notifyBody")}</p>
          {environment.onHere ? (
            <p className="flex items-center gap-1.5 text-sm text-success" role="status">
              <CircleCheck className="size-4" aria-hidden="true" />
              {tDevices("onHere")}
            </p>
          ) : notifyNote ? (
            <p className="text-sm">{notifyNote}</p>
          ) : (
            <Button
              variant="outline"
              className="w-fit"
              disabled={turningOn || !push?.publicKey}
              onClick={() => void turnOn()}
            >
              {tDevices("turnOn")}
            </Button>
          )}
        </li>
        <li className="flex flex-col gap-2 rounded-2xl border bg-card p-5">
          <h2 className="flex items-center gap-2 font-medium">
            <Download className="size-4 text-muted-foreground" aria-hidden="true" />
            {t("personalize.installTitle")}
          </h2>
          <p className="text-sm text-muted-foreground">{t("personalize.installBody")}</p>
          {environment.installed ? (
            <p className="text-sm">{t("personalize.installed")}</p>
          ) : environment.canInstall ? (
            <Button
              variant="outline"
              className="w-fit"
              onClick={async () => {
                await promptInstall();
                setEnvironment((current) => ({ ...current, canInstall: hasInstallPrompt() }));
              }}
            >
              {tDevices("install")}
            </Button>
          ) : (
            <p className="text-sm">
              {environment.homeScreenFirst ? tDevices("homeScreenFirst") : t("personalize.installManual")}
            </p>
          )}
        </li>
        <BackupsCard />
      </ul>
      <Button asChild size="lg" className="self-center rounded-full px-5">
        <Link href="/">{t("personalize.finish")}</Link>
      </Button>
    </section>
  );
}

/** Where backups go now, and a bucket added here when they stay on this machine. */
function BackupsCard() {
  const t = useTranslations("onboarding");
  const [view, setView] = useState<BackupSettingsView | null>(null);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    apiFetch("/api/operations/backups", { cache: "no-store" })
      .then(async (response) => (response.ok ? ((await response.json()) as { data?: BackupSettingsView }) : null))
      .then((body) => {
        if (typeof body?.data?.keepCount === "number") setView(body.data);
      })
      .catch(() => {});
  }, []);

  return (
    <li className="flex flex-col gap-2 rounded-2xl border bg-card p-5" data-testid="personalize-backups">
      <h2 className="flex items-center gap-2 font-medium">
        <DatabaseBackup className="size-4 text-muted-foreground" aria-hidden="true" />
        {t("personalize.backupsTitle")}
      </h2>
      <p className="text-sm text-muted-foreground">{t("personalize.backupsBody")}</p>
      {view ? <BackupsWhere view={view} /> : null}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {view?.staysHere ? (
          <Dialog open={adding} onOpenChange={setAdding}>
            <DialogTrigger asChild>
              <Button variant="outline" className="w-fit">
                {t("personalize.backupsAdd")}
              </Button>
            </DialogTrigger>
            <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
              <DialogHeader>
                <DialogTitle>{t("personalize.backupsDialogTitle")}</DialogTitle>
                <DialogDescription>{t("personalize.backupsDialogBody")}</DialogDescription>
              </DialogHeader>
              <BackupsForm
                view={view}
                startWith="BUCKET"
                onSaved={(saved) => {
                  setView(saved);
                  setAdding(false);
                }}
              />
            </DialogContent>
          </Dialog>
        ) : null}
        <Link href="/admin/settings#backups" className="w-fit py-1 text-sm text-primary underline underline-offset-4">
          {t("personalize.backupsLink")}
        </Link>
      </div>
    </li>
  );
}
