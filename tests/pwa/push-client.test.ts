import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetThisDevice, rememberDeviceId, rememberedDeviceId } from "@/lib/push-client";

// Signing out on this device: the server forgets the device first (while the
// session still works), then the browser drops its push subscription.

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("forgetting this device at sign-out", () => {
  it("asks the server with the CSRF header, then unsubscribes the browser", async () => {
    const order: string[] = [];
    const unsubscribe = vi.fn(async () => {
      order.push("unsubscribe");
      return true;
    });
    const registration = { pushManager: { getSubscription: async () => ({ unsubscribe }) } };
    vi.stubGlobal("localStorage", memoryStorage());
    vi.stubGlobal("document", { cookie: "batmail_csrf=csrf-token-456" });
    vi.stubGlobal("window", { PushManager: function PushManager() {} });
    vi.stubGlobal("Notification", function Notification() {});
    vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => registration } });
    const fetch = vi.fn(async (input: string, init?: RequestInit) => {
      order.push(`${init?.method} ${input} ${new Headers(init?.headers).get("x-csrf-token")}`);
      return new Response(JSON.stringify({ success: true }));
    });
    vi.stubGlobal("fetch", fetch);

    rememberDeviceId("01984d40-67d0-7bd1-bb56-34c144239001");
    await forgetThisDevice();

    expect(order).toEqual([
      "DELETE /api/devices/01984d40-67d0-7bd1-bb56-34c144239001?reason=signed_out csrf-token-456",
      "unsubscribe",
    ]);
    expect(rememberedDeviceId()).toBeNull();
  });

  it("still drops the subscription when the server can't be reached", async () => {
    const unsubscribe = vi.fn(async () => true);
    vi.stubGlobal("localStorage", memoryStorage());
    vi.stubGlobal("document", { cookie: "" });
    vi.stubGlobal("window", { PushManager: function PushManager() {} });
    vi.stubGlobal("Notification", function Notification() {});
    vi.stubGlobal("navigator", {
      serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => ({ unsubscribe }) } }) },
    });
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("offline"))));

    rememberDeviceId("01984d40-67d0-7bd1-bb56-34c144239001");
    await forgetThisDevice();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(rememberedDeviceId()).toBeNull();
  });
});
