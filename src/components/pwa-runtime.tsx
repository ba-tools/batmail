"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { cacheOfflineAccounts, syncOfflineDrafts } from "@/lib/offline-vault";
import { captureInstallPrompt } from "@/lib/pwa-install";
import { currentSubscription, rememberDeviceId, rememberedDeviceId } from "@/lib/push-client";
import { apiFetch } from "@/platform/http/client-fetch";

type BadgeNavigator = Navigator & {
  setAppBadge?: (count?: number) => Promise<void>;
};

async function refreshBadge() {
  try {
    const response = await apiFetch("/api/mailbox/summary");
    if (!response.ok) return;
    const body = (await response.json()) as {
      data?: { unread?: number };
    };
    await (navigator as BadgeNavigator).setAppBadge?.(
      body.data?.unread ?? 0,
    );
  } catch {
    // Badge state is opportunistic and never blocks mailbox work.
  }
}

async function refreshOfflineAccounts() {
  try {
    const response = await apiFetch("/api/accounts");
    if (!response.ok) return;
    const body = (await response.json()) as {
      data?: Array<{
        id: string;
        emailAddress: string;
        displayName: string | null;
        isActive: boolean;
      }>;
    };
    await cacheOfflineAccounts(
      (body.data ?? [])
        .filter((account) => account.isActive)
        .map(({ id, emailAddress, displayName }) => ({
          id,
          emailAddress,
          displayName,
        })),
    );
  } catch {
    // An existing encrypted identity snapshot remains usable offline.
  }
}

type Translate = ReturnType<typeof useTranslations<"pwa">>;

async function synchronize(t: Translate) {
  const result = await syncOfflineDrafts();
  if (result.synced > 0) {
    toast.success(
      result.queued > 0
        ? t("queuedOffline", { count: result.queued })
        : t("syncedOffline", { count: result.synced }),
      { id: "batmail-offline-sync" },
    );
  }
  await Promise.all([refreshBadge(), refreshOfflineAccounts()]);
}

/** A path inside this app, or null: a notice never leads anywhere else. */
export function notificationTarget(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
    return null;
  }
  return value;
}

/**
 * Every page: registers the static-only service worker and keeps the install
 * prompt. Nothing here reads or writes private device storage.
 */
export function PwaRuntime({ version }: { version: string }) {
  const t = useTranslations("pwa");
  const router = useRouter();
  const translate = useRef(t);
  const navigate = useRef(router);
  useEffect(() => {
    translate.current = t;
    navigate.current = router;
  });

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    let cancelled = false;
    let reloadWhenReady = false;
    // "Update ready · Reload": the new version waits until the person chooses
    // it, so nothing reloads while they're writing.
    const announceUpdate = () => {
      toast(translate.current("updateReady"), {
        id: "batmail-update",
        duration: Infinity,
        action: {
          label: translate.current("reload"),
          onClick: () => window.dispatchEvent(new Event("batmail:apply-update")),
        },
      });
    };
    const applyUpdate = () => {
      void navigator.serviceWorker.getRegistration().then((registration) => {
        if (registration?.waiting) {
          reloadWhenReady = true;
          registration.waiting.postMessage({ type: "SKIP_WAITING" });
        } else {
          window.location.reload();
        }
      });
    };
    const onControllerChange = () => {
      if (reloadWhenReady) window.location.reload();
    };

    async function register() {
      const registration = await navigator.serviceWorker.register(`/sw.js?v=${encodeURIComponent(version)}`, {
        scope: "/",
        updateViaCache: "none",
      });
      if (cancelled) return;
      await registration.update();
      if (registration.waiting) {
        window.dispatchEvent(new Event("batmail:update-available"));
      }
      registration.addEventListener("updatefound", () => {
        const installing = registration.installing;
        installing?.addEventListener("statechange", () => {
          if (
            installing.state === "installed" &&
            navigator.serviceWorker.controller
          ) {
            window.dispatchEvent(new Event("batmail:update-available"));
          }
        });
      });
    }

    // A tapped notice: open its message here, in the page, so a message
    // being written stays as it is.
    const onWorkerMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; url?: unknown } | null;
      if (data?.type !== "batmail:open") return;
      const target = notificationTarget(data.url);
      if (target) navigate.current.push(target);
    };

    const onInstallPrompt = (event: Event) => captureInstallPrompt(event);
    window.addEventListener("beforeinstallprompt", onInstallPrompt);
    window.addEventListener("batmail:update-available", announceUpdate);
    window.addEventListener("batmail:apply-update", applyUpdate);
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
    navigator.serviceWorker.addEventListener("message", onWorkerMessage);
    void register().catch(() => undefined);

    return () => {
      cancelled = true;
      window.removeEventListener("beforeinstallprompt", onInstallPrompt);
      window.removeEventListener("batmail:update-available", announceUpdate);
      window.removeEventListener("batmail:apply-update", applyUpdate);
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      navigator.serviceWorker.removeEventListener("message", onWorkerMessage);
    };
  }, [version]);

  return null;
}

/**
 * A device that turned notifications on says it is still here (its "last
 * seen"). If the browser dropped its subscription, the entry is removed; if
 * the entry was removed elsewhere, the browser drops its subscription.
 */
async function heartbeat() {
  const id = rememberedDeviceId();
  if (!id || typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    const subscription = await currentSubscription();
    if (!subscription) {
      await apiFetch(`/api/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
      rememberDeviceId(null);
      return;
    }
    const response = await apiFetch(`/api/devices/${encodeURIComponent(id)}`, { method: "POST" });
    if (response.status === 404) {
      // Removed on another device: it stays removed here too.
      rememberDeviceId(null);
      await subscription.unsubscribe().catch(() => false);
    }
  } catch {
    // Offline or signed out: try again next time.
  }
}

/**
 * Signed-in pages only: syncs offline drafts, refreshes the encrypted address
 * snapshot and the app badge. It never runs on the sign-in page, so signing
 * out can't be followed by fresh device data.
 */
export function DeviceSync() {
  const t = useTranslations("pwa");
  const translate = useRef(t);
  useEffect(() => {
    translate.current = t;
  });

  useEffect(() => {
    const onOnline = () => void synchronize(translate.current);
    // New-mail notices now come as Web Push from the worker; here the badge
    // just follows live updates.
    const onMailboxChanged = () => void refreshBadge();

    window.addEventListener("online", onOnline);
    window.addEventListener("batmail:mailbox-changed", onMailboxChanged);
    void synchronize(translate.current);
    void heartbeat();

    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("batmail:mailbox-changed", onMailboxChanged);
    };
  }, []);

  return null;
}
