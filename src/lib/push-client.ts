// Browser side of Web Push. Permission is asked for only when
// the person taps "Turn on notifications", never on load.
import { safeLocalStorage } from "@/lib/safe-local-storage";
import { apiFetch } from "@/platform/http/client-fetch";

const DEVICE_KEY = "batmail:push-device-id";

export function pushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    typeof Notification !== "undefined"
  );
}

/** iPhone and iPad allow notifications only once the app is on the Home Screen. */
export function needsHomeScreenFirst(): boolean {
  if (typeof window === "undefined") return false;
  const ios =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return ios && !standalone;
}

/** A plain default name, such as "Safari on iPhone". The person can change it. */
export function defaultDeviceName(): { browser: string; platform: string } {
  const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const browser = /Edg\//.test(agent)
    ? "Edge"
    : /Firefox\//.test(agent)
      ? "Firefox"
      : /Chrome\//.test(agent)
        ? "Chrome"
        : /Safari\//.test(agent)
          ? "Safari"
          : "Browser";
  const platform = /iPhone/.test(agent)
    ? "iPhone"
    : /iPad/.test(agent)
      ? "iPad"
      : /Android/.test(agent)
        ? "Android"
        : /Mac OS X/.test(agent)
          ? "macOS"
          : /Windows/.test(agent)
            ? "Windows"
            : /Linux/.test(agent)
              ? "Linux"
              : "";
  return { browser, platform };
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const padded = base64url.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(base64url.length / 4) * 4, "=");
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

/**
 * This browser's subscription, or null. Uses getRegistration(), which answers
 * at once: `ready` never settles when no service worker is installed, and
 * sign-out must not wait on it.
 */
export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  return registration ? registration.pushManager.getSubscription() : null;
}

export async function subscribe(publicKey: string): Promise<PushSubscription> {
  const registration = await navigator.serviceWorker.ready;
  return registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: keyBytes(publicKey),
  });
}

export function rememberedDeviceId(): string | null {
  return safeLocalStorage.getItem(DEVICE_KEY);
}

export function rememberDeviceId(id: string | null) {
  if (id) safeLocalStorage.setItem(DEVICE_KEY, id);
  else {
    try {
      globalThis.localStorage?.removeItem(DEVICE_KEY);
    } catch {
      // Nothing stored, or storage unavailable.
    }
  }
}

/**
 * Sign-out on this device: the server forgets the device (while the session
 * still works), then the browser drops its subscription.
 */
export async function forgetThisDevice(): Promise<void> {
  const id = rememberedDeviceId();
  if (id) {
    // A state-changing request: apiFetch adds the CSRF header the server
    // requires, so the device really is forgotten.
    await apiFetch(`/api/devices/${encodeURIComponent(id)}?reason=signed_out`, { method: "DELETE" }).catch(
      () => undefined,
    );
  }
  rememberDeviceId(null);
  const subscription = await currentSubscription().catch(() => null);
  await subscription?.unsubscribe().catch(() => false);
}
