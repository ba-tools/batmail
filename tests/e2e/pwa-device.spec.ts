import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { expectNoAxeViolations } from "./support/axe";
import { signIn } from "./support/session";

// This device, end to end, on a production build with the real service
// worker, the real server and its database (playwright.pwa.config): turning
// notifications on, what Cache Storage may hold, the sign-out wipe, a
// tapped notice, and "Update ready · Reload".

// Full Chromium (new headless): the lightweight headless shell can't show
// notifications.
test.use({ serviceWorkers: "allow", channel: "chromium" });

/** What Cache Storage may ever hold: the signed-out offline screen and static files. */
function isStaticShell(url: string) {
  const path = new URL(url).pathname;
  return (
    path === "/offline" ||
    path === "/manifest.webmanifest" ||
    /^\/(icon-[a-z0-9-]+|apple-touch-icon)\.png$/.test(path) ||
    path.startsWith("/_next/static/")
  );
}

async function cachedUrls(page: Page) {
  return page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      urls.push(...(await cache.keys()).map((request) => request.url));
    }
    return urls;
  });
}

async function waitForWorker(page: Page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
}

/**
 * This Chromium has no push service, so PushManager alone is stood in for,
 * on its prototype: permission, the service worker, the server routes, the
 * database and the vault are all real. The subscription lives in
 * localStorage so it outlasts page loads, and the badge is recorded.
 */
async function standInForPushService(context: BrowserContext, page: Page, calls: string[]) {
  await page.exposeBinding("__record", (_source, call: string) => {
    calls.push(call);
  });
  await context.addInitScript(() => {
    const record = (call: string) =>
      (window as unknown as { __record?: (call: string) => Promise<void> }).__record?.(call);
    const key = "e2e-push-subscription";
    const make = (endpoint: string) => ({
      endpoint,
      expirationTime: null,
      toJSON: () => ({
        endpoint,
        expirationTime: null,
        // A well-formed P-256 public key and auth secret.
        keys: { p256dh: `B${"A".repeat(86)}`, auth: "A".repeat(22) },
      }),
      unsubscribe: async () => {
        localStorage.removeItem(key);
        void record("unsubscribed");
        return true;
      },
    });
    PushManager.prototype.getSubscription = async function () {
      const endpoint = localStorage.getItem(key);
      return (endpoint ? make(endpoint) : null) as unknown as PushSubscription;
    };
    PushManager.prototype.subscribe = async function (options?: PushSubscriptionOptionsInit) {
      if (!options?.applicationServerKey) throw new Error("No server key");
      const endpoint = `https://fcm.googleapis.com/fcm/send/e2e-${crypto.randomUUID()}`;
      localStorage.setItem(key, endpoint);
      void record("subscribed");
      return make(endpoint) as unknown as PushSubscription;
    };
    navigator.setAppBadge = async (count?: number) => void record(`badge:${count}`);
    navigator.clearAppBadge = async () => void record("badge:cleared");
    // Headless Chromium shows notifications but keeps none on screen, so the
    // page's own view of them is recorded: shown, then closed.
    const onScreen: string[] = [];
    const show = ServiceWorkerRegistration.prototype.showNotification;
    ServiceWorkerRegistration.prototype.showNotification = async function (title: string, options?: NotificationOptions) {
      onScreen.push(title);
      await show.call(this, title, options).catch(() => undefined);
    };
    ServiceWorkerRegistration.prototype.getNotifications = async function () {
      return onScreen.map((title) => ({
        title,
        close: () => {
          onScreen.splice(onScreen.indexOf(title), 1);
          void record(`closed:${title}`);
        },
      })) as unknown as Notification[];
    };
  });
}

test("turning notifications on stores the device; signing out wipes everything private on it", async ({
  context,
  page,
  baseURL,
}) => {
  await context.grantPermissions(["notifications"], { origin: baseURL! });
  const calls: string[] = [];
  await standInForPushService(context, page, calls);
  await signIn(context, baseURL!);

  // Turn notifications on, through the real routes.
  await page.goto("/admin/settings#devices");
  await waitForWorker(page);
  const section = page.getByRole("region", { name: "Devices and notifications" });
  await section.getByRole("button", { name: "Turn on notifications" }).click();
  await expect(page.getByText("Notifications turned on")).toBeVisible();
  await expect(section.getByRole("list", { name: "Devices with notifications" }).getByText("This device")).toBeVisible();
  await expectNoAxeViolations(page);
  const listed = await context.request.get(new URL("/api/devices", baseURL).toString());
  const devices = ((await listed.json()) as { data: Array<Record<string, unknown>> }).data;
  expect(devices).toHaveLength(1);
  // The browser never sees the subscription again.
  expect(JSON.stringify(devices)).not.toContain("fcm.googleapis.com");

  // The mailbox, with its live-updates stream and private API calls.
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
  const streamed = await page.evaluate(async () => {
    const controller = new AbortController();
    const response = await fetch("/api/events", { signal: controller.signal });
    const reader = response.body!.getReader();
    const first = await reader.read();
    controller.abort();
    await fetch("/api/mailbox/summary");
    await fetch("/api/accounts");
    return { status: response.status, type: response.headers.get("content-type"), bytes: first.value?.length ?? 0 };
  });
  expect(streamed).toMatchObject({ status: 200, type: expect.stringContaining("text/event-stream") });
  expect(streamed.bytes).toBeGreaterThan(0);
  await page.goto("/admin/settings");
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();

  // Nothing authenticated is ever in Cache Storage: no API answer (the
  // live-updates stream included) and no signed-in page.
  const urls = await cachedUrls(page);
  expect(urls.length).toBeGreaterThan(0);
  expect(urls.filter((url) => !isStaticShell(url))).toEqual([]);

  // Private things this device now holds.
  await page.evaluate(async () => {
    await caches.open("batmail-private-probe").then((cache) => cache.put("/probe", new Response("private")));
    const registration = await navigator.serviceWorker.ready;
    await registration.showNotification("Ada Lovelace: Engine notes", { body: "hello@example.com", tag: "batmail-probe" });
    await navigator.setAppBadge(3);
  });
  const before = await page.evaluate(async () => ({
    databases: (await indexedDB.databases()).map((database) => database.name),
    notifications: (await (await navigator.serviceWorker.ready).getNotifications()).length,
    deviceId: localStorage.getItem("batmail:push-device-id"),
  }));
  expect(before.databases).toContain("batmail-offline");
  expect(before.notifications).toBe(1);
  expect(before.deviceId).toBeTruthy();

  // Sign out.
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/sign-in/, { timeout: 20_000 });

  const after = await page.evaluate(async () => {
    const registrations = await navigator.serviceWorker.getRegistrations();
    let notifications = 0;
    for (const registration of registrations) notifications += (await registration.getNotifications()).length;
    return {
      caches: await caches.keys(),
      databases: (await indexedDB.databases()).map((database) => database.name),
      notifications,
      deviceId: localStorage.getItem("batmail:push-device-id"),
      subscription: localStorage.getItem("e2e-push-subscription"),
    };
  });
  expect(after.caches).not.toContain("batmail-private-probe");
  expect(after.databases).not.toContain("batmail-offline");
  expect(after.notifications).toBe(0);
  expect(after.deviceId).toBeNull();
  expect(after.subscription).toBeNull();
  expect(calls).toContain("unsubscribed");
  // The notice on screen was closed by the wipe itself.
  expect(calls).toContain("closed:Ada Lovelace: Engine notes");
  expect(calls.slice(calls.indexOf("badge:3"))).toContain("badge:cleared");
  // What the sign-in page's worker keeps again is only the static shell.
  expect((await cachedUrls(page)).filter((url) => !isStaticShell(url))).toEqual([]);

  // The server forgot the device too.
  expect((await context.request.get(new URL("/api/devices", baseURL).toString())).status()).toBe(401);
  await signIn(context, baseURL!);
  const afterwards = await context.request.get(new URL("/api/devices", baseURL).toString());
  expect(((await afterwards.json()) as { data: unknown[] }).data).toEqual([]);
});

test("a tapped notice opens the message in the window already open, without reloading it", async ({
  context,
  page,
  baseURL,
}) => {
  await page.goto("/offline");
  await waitForWorker(page);
  await page.evaluate(() => {
    (window as unknown as { __stillHere: boolean }).__stillHere = true;
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  await worker.evaluate(async () => {
    const scope = self as unknown as { openNotificationTarget: (url: string) => Promise<unknown> };
    await scope.openNotificationTarget("/offline?message=m1&messageAccountId=a1");
  });
  await expect(page).toHaveURL(/\/offline\?message=m1&messageAccountId=a1$/);
  expect(await page.evaluate(() => (window as unknown as { __stillHere?: boolean }).__stillHere)).toBe(true);

  // A link off the app is never followed.
  await worker.evaluate(async () => {
    const scope = self as unknown as { openNotificationTarget: (url: string) => Promise<unknown> };
    await scope.openNotificationTarget("//evil.example/phish");
  });
  await page.waitForTimeout(500);
  expect(new URL(page.url()).origin).toBe(new URL(baseURL!).origin);
  expect(context.pages()).toHaveLength(1);
});

test("a new version waits for Reload, never reloading while the owner writes", async ({ page }) => {
  await page.goto("/sign-in");
  await waitForWorker(page);
  await page.evaluate(() => {
    (window as unknown as { __stillHere: boolean }).__stillHere = true;
  });
  const field = page.getByLabel("Access key");
  await field.fill("half-written");

  // A new build arrives: its worker installs and waits.
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/sw.js?v=e2e-next-build", { scope: "/", updateViaCache: "none" });
  });
  const reload = page.getByRole("button", { name: "Reload" });
  await expect(page.getByText("Update ready")).toBeVisible({ timeout: 15_000 });
  await expect(reload).toBeVisible();
  await expectNoAxeViolations(page);

  // Nothing reloads on its own, however long it waits.
  await page.waitForTimeout(2_000);
  expect(await page.evaluate(() => (window as unknown as { __stillHere?: boolean }).__stillHere)).toBe(true);
  await expect(field).toHaveValue("half-written");
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).not.toContain("e2e-next-build");

  // The owner chooses Reload: the new version takes over.
  await reload.click();
  await page.waitForFunction(() => !(window as unknown as { __stillHere?: boolean }).__stillHere);
  await page.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL.includes("e2e-next-build") === true);
});
