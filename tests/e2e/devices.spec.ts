import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request, type Route, type TestInfo } from "@playwright/test";
import { signIn } from "./support/session";

// Settings → Devices and notifications, and sign-out, with the browser's
// push APIs stubbed (the real service worker is covered by the PWA spec).

const publicKey = "B".repeat(87);

type Device = { id: string; name: string; enabled: boolean; contentMode: string; lastSeenAt: string };

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

async function stubPushApis(page: Page) {
  await page.addInitScript(({ key }) => {
    const state = { asked: 0, unsubscribed: 0, subscription: null as null | Record<string, unknown> };
    (window as unknown as { __push: typeof state }).__push = state;
    class FakeNotification {
      static permission: NotificationPermission = "default";
      static async requestPermission() {
        state.asked += 1;
        FakeNotification.permission = "granted";
        return "granted" as const;
      }
    }
    Object.defineProperty(window, "Notification", { value: FakeNotification, configurable: true });
    Object.defineProperty(window, "PushManager", { value: function PushManager() {}, configurable: true });
    const pushManager = {
      getSubscription: async () => state.subscription,
      subscribe: async (options: { applicationServerKey: Uint8Array }) => {
        if (!options.applicationServerKey?.length) throw new Error("no key");
        state.subscription = {
          endpoint: "https://fcm.googleapis.com/fcm/send/device-1",
          toJSON: () => ({
            endpoint: "https://fcm.googleapis.com/fcm/send/device-1",
            expirationTime: null,
            keys: { p256dh: key, auth: "A".repeat(22) },
          }),
          unsubscribe: async () => {
            state.unsubscribed += 1;
            state.subscription = null;
            return true;
          },
        };
        return state.subscription;
      },
    };
    const registration = {
      pushManager,
      waiting: null,
      update: async () => undefined,
      addEventListener: () => undefined,
      unregister: async () => true,
      getNotifications: async () => [],
    };
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        ready: Promise.resolve(registration),
        register: async () => registration,
        getRegistration: async () => registration,
        getRegistrations: async () => [registration],
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        controller: null,
      },
    });
  }, { key: publicKey });
}

async function mockApi(page: Page) {
  const requests: Request[] = [];
  const devices: Device[] = [];
  // pushEnabled: the server has push set up; removedElsewhere: this
  // device's entry was removed from another device.
  const state = { pushEnabled: true, removedElsewhere: false };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    requests.push(request);
    const path = new URL(request.url()).pathname;
    const method = request.method();
    // Like the server: a state-changing request without the CSRF header is refused.
    if (!["GET", "HEAD"].includes(method) && !request.headers()["x-csrf-token"]) {
      return json(route, { error: "Cross-site request refused", code: "CSRF" }, 403);
    }
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, drafts: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/push/config") {
      return json(route, state.pushEnabled ? { enabled: true, publicKey } : { enabled: false, publicKey: null });
    }
    if (path === "/api/trusted-senders") return json(route, { data: [] });
    if (path === "/api/emails") {
      return json(route, { data: [], pagination: { limit: 50, total: 0, hasMore: false, nextCursor: null } });
    }
    if (path === "/api/devices" && method === "GET") return json(route, { data: devices });
    if (path === "/api/devices" && method === "POST") {
      const body = request.postDataJSON() as { name: string };
      devices.push({
        id: "01984d40-67d0-7bd1-bb56-34c144239001",
        name: body.name,
        enabled: true,
        contentMode: "SENDER_AND_SUBJECT",
        lastSeenAt: "2026-11-15T09:00:00.000Z",
      });
      return json(route, { data: { id: devices[0].id, created: true } }, 201);
    }
    const device = path.match(/^\/api\/devices\/([^/]+)$/);
    if (device) {
      if (method === "POST" && state.removedElsewhere) return json(route, { error: "Not found" }, 404);
      if (method === "DELETE") devices.splice(0, devices.length);
      return json(route, { success: true });
    }
    return json(route, { data: [] });
  });
  return { requests, state };
}

// iPhone and iPad browsers need the Home Screen app first.
const isIphone = (testInfo: TestInfo) =>
  testInfo.project.name === "phone-iphone" || testInfo.project.name === "tablet-ipad";

// Some tests visit two pages, each compiled on first use by the development server.
test.describe.configure({ timeout: 90_000 });

let api: Awaited<ReturnType<typeof mockApi>>;
test.beforeEach(async ({ context, page, baseURL }, testInfo) => {
  await signIn(context, baseURL!);
  if (!testInfo.title.startsWith("before install")) await stubPushApis(page);
  api = await mockApi(page);
  // Signing out goes to the real server, so the session really ends.
  await page.route("**/api/session", (route) => route.continue());
});

// in an iPhone or iPad browser the push APIs don't exist until the app
// is on the Home Screen. No fake push APIs here, on purpose.
async function hidePushApis(page: Page, agent: "iphone" | "ipad-desktop") {
  await page.addInitScript((kind) => {
    delete (window as unknown as Record<string, unknown>).PushManager;
    delete (window as unknown as Record<string, unknown>).Notification;
    if (kind === "ipad-desktop") {
      // iPadOS Safari asks for desktop sites: a Mac user agent, but touch.
      Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
      Object.defineProperty(navigator, "maxTouchPoints", { get: () => 5 });
    }
  }, agent);
}

for (const [label, agent, userAgent] of [
  [
    "iPhone",
    "iphone",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  ],
  [
    "iPad asking for desktop sites",
    "ipad-desktop",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
  ],
] as const) {
  test.describe(label, () => {
    test.use({ userAgent });
    test(`before install, ${label} explains the Home Screen step`, async ({ page }, testInfo) => {
      test.skip(testInfo.project.name !== "desktop-macos", "One project is enough; the user agent is set here");
      await hidePushApis(page, agent);
      await page.goto("/admin/settings#devices");
      const section = page.getByRole("region", { name: "Devices and notifications" });
      await expect(section.getByText(/add to home screen/i)).toBeVisible();
      await expect(section.getByText(/doesn't support notifications|can't show notifications/i)).toHaveCount(0);
      await expect(section.getByRole("button", { name: "Turn on notifications" })).toHaveCount(0);
      // The Home Screen step is also how to install: no browser-menu hint.
      await expect(section.getByText(/in the browser's menu/)).toHaveCount(0);
      await expectAccessibleSection(page);
    });
  });
}

test("before install, a browser without push says it can't, with no Home Screen step", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-macos", "One project is enough");
  await page.addInitScript(() => {
    delete (window as unknown as Record<string, unknown>).PushManager;
  });
  await page.goto("/admin/settings#devices");
  const section = page.getByRole("region", { name: "Devices and notifications" });
  await expect(section.getByText(/add to home screen/i)).toHaveCount(0);
  await expect(section.getByRole("button", { name: "Turn on notifications" })).toHaveCount(0);
});

test("an iPhone app on the Home Screen can turn notifications on", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "phone-iphone", "iPhone only");
  await page.addInitScript(() => {
    const original = window.matchMedia.bind(window);
    window.matchMedia = (query: string) =>
      query === "(display-mode: standalone)"
        ? ({ ...original(query), matches: true } as MediaQueryList)
        : original(query);
  });
  await page.goto("/admin/settings#devices");
  const section = page.getByRole("region", { name: "Devices and notifications" });
  await expect(section.getByRole("button", { name: "Turn on notifications" })).toBeVisible();
  await expect(section.getByText(/add to home screen/i)).toHaveCount(0);
});

test("notifications are asked for only on tap, then the device is listed and adjustable", async ({ page }, testInfo) => {
  await page.goto("/admin/settings#devices");
  const section = page.getByRole("region", { name: "Devices and notifications" });
  if (isIphone(testInfo)) {
    // iPhone in the browser: explain the Home Screen step instead.
    await expect(section.getByText(/add to home screen/i)).toBeVisible();
    await expect(section.getByRole("button", { name: "Turn on notifications" })).toHaveCount(0);
    return;
  }
  await expect(section.getByRole("button", { name: "Turn on notifications" })).toBeVisible();
  // Nothing was asked on load.
  expect(await page.evaluate(() => (window as unknown as { __push: { asked: number } }).__push.asked)).toBe(0);
  // The browser-made default arrives once the page has hydrated; typing
  // before then races it.
  await expect(section.getByLabel("Name for this device")).not.toHaveValue("");
  await section.getByLabel("Name for this device").fill("My laptop");
  await section.getByRole("button", { name: "Turn on notifications" }).click();
  await expect(page.getByText("Notifications turned on")).toBeVisible();
  const registered = api.requests.find((request) => request.method() === "POST" && request.url().endsWith("/api/devices"))!;
  expect(registered.postDataJSON()).toMatchObject({
    name: "My laptop",
    subscription: { endpoint: "https://fcm.googleapis.com/fcm/send/device-1", keys: { auth: "A".repeat(22) } },
  });
  const list = section.getByRole("list", { name: "Devices with notifications" });
  await expect(list.getByText("My laptop").first()).toBeVisible();
  await expect(list.getByText("This device")).toBeVisible();
  await expect(list.getByText(/^Last seen /)).toBeVisible();
  await expect(section.getByText("Notifications are on for this device.")).toBeVisible();
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);

  const patch = page.waitForRequest((request) => request.method() === "PATCH");
  await list.getByRole("switch", { name: "Notifications on My laptop" }).click();
  expect((await patch).postDataJSON()).toEqual({ enabled: false });

  const content = page.waitForRequest((request) => request.method() === "PATCH");
  await list.getByRole("combobox", { name: "What notifications on My laptop show" }).click();
  await page.getByRole("option", { name: "No content, just the address" }).click();
  expect((await content).postDataJSON()).toEqual({ contentMode: "NO_CONTENT" });

  await list.getByRole("button", { name: "Remove My laptop" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.getByText(/stops getting notifications/)).toBeVisible();
  const removal = page.waitForRequest((request) => request.method() === "DELETE");
  await confirm.getByRole("button", { name: "Remove" }).click();
  expect(new URL((await removal).url()).pathname).toBe("/api/devices/01984d40-67d0-7bd1-bb56-34c144239001");
  // This device also drops its browser subscription.
  await expect.poll(() => page.evaluate(() => (window as unknown as { __push: { unsubscribed: number } }).__push.unsubscribed)).toBe(1);
});

test("signing out removes this device's notifications before ending the session", async ({ page }, testInfo) => {
  test.skip(isIphone(testInfo), "Notifications are off in iPhone and iPad browsers until the app is on the Home Screen");
  await page.goto("/admin/settings#devices");
  await page.getByRole("button", { name: "Turn on notifications" }).click();
  await expect(page.getByText("Notifications turned on")).toBeVisible();
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  // Signing out wipes the device first, which can take a moment.
  await expect(page).toHaveURL(/\/sign-in/, { timeout: 20_000 });
  const removal = api.requests.find((request) => request.method() === "DELETE" && request.url().includes("/api/devices/"));
  expect(removal && new URL(removal.url()).searchParams.get("reason")).toBe("signed_out");
  // It carries the CSRF header, so the server really forgets the device.
  expect(removal!.headers()["x-csrf-token"]).toBeTruthy();
});

test("installing: the browser's own prompt where it has one, the menu otherwise", async ({ page }, testInfo) => {
  test.skip(isIphone(testInfo), "iPhone and iPad install from Share, explained above");
  await page.goto("/admin/settings#devices");
  const section = page.getByRole("region", { name: "Devices and notifications" });
  await expect(section.getByText(/in the browser's menu/)).toBeVisible();
  await expect(section.getByRole("button", { name: "Install Batmail" })).toHaveCount(0);
  // The page listens for the prompt only once it is running in the browser:
  // the device name is filled in at that point.
  await expect(section.getByLabel("Name for this device")).not.toHaveValue("");

  // A browser that can install (Chrome, Edge) offers its prompt.
  await page.evaluate(() => {
    const event = new Event("beforeinstallprompt", { cancelable: true }) as Event & {
      prompt: () => Promise<void>;
      userChoice: Promise<{ outcome: string }>;
    };
    (window as unknown as { __prompted: number }).__prompted = 0;
    event.prompt = async () => {
      (window as unknown as { __prompted: number }).__prompted += 1;
    };
    event.userChoice = Promise.resolve({ outcome: "accepted" });
    window.dispatchEvent(event);
  });
  await section.getByRole("button", { name: "Install Batmail" }).click();
  expect(await page.evaluate(() => (window as unknown as { __prompted: number }).__prompted)).toBe(1);
  await expect(section.getByRole("button", { name: "Install Batmail" })).toHaveCount(0);
  await expectAccessibleSection(page);
});

test("the installed app says so instead of offering to install", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-macos", "One project is enough");
  await page.addInitScript(() => {
    const original = window.matchMedia.bind(window);
    window.matchMedia = (query: string) =>
      query === "(display-mode: standalone)" ? ({ ...original(query), matches: true } as MediaQueryList) : original(query);
  });
  await page.goto("/admin/settings#devices");
  const section = page.getByRole("region", { name: "Devices and notifications" });
  await expect(section.getByText("Batmail is installed on this device.")).toBeVisible();
  await expect(section.getByText(/in the browser's menu/)).toHaveCount(0);
});

async function expectAccessibleSection(page: Page) {
  const results = await new AxeBuilder({ page }).include("#devices").analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

test("a server without push says so, with nothing to turn on", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-macos" && testInfo.project.name !== "phone-android", "Browsers with push");
  api.state.pushEnabled = false;
  await page.goto("/admin/settings#devices");
  const section = page.getByRole("region", { name: "Devices and notifications" });
  await expect(section.getByText("Notifications aren't set up on this server yet.")).toBeVisible();
  await expect(section.getByRole("button", { name: "Turn on notifications" })).toHaveCount(0);
  await expectAccessibleSection(page);
});

test("a browser that blocked notifications is told where to allow them, and never asked", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-macos" && testInfo.project.name !== "phone-android", "Browsers with push");
  await page.addInitScript(() => {
    (window.Notification as unknown as { permission: NotificationPermission }).permission = "denied";
  });
  await page.goto("/admin/settings#devices");
  const section = page.getByRole("region", { name: "Devices and notifications" });
  await expect(section.getByText(/Notifications are blocked for Batmail in this browser's settings/)).toBeVisible();
  await expect(section.getByRole("button", { name: "Turn on notifications" })).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __push: { asked: number } }).__push.asked)).toBe(0);
  await expectAccessibleSection(page);
});

test("a device removed from another device drops its subscription here at the next visit", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-macos", "One project is enough");
  await page.goto("/admin/settings#devices");
  const section = page.getByRole("region", { name: "Devices and notifications" });
  await section.getByRole("button", { name: "Turn on notifications" }).click();
  await expect(section.getByRole("list", { name: "Devices with notifications" })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("batmail:push-device-id"))).toBeTruthy();

  // The browser keeps its permission and subscription across visits.
  await page.addInitScript(() => {
    if (!localStorage.getItem("batmail:push-device-id")) return;
    (window.Notification as unknown as { permission: NotificationPermission }).permission = "granted";
    void navigator.serviceWorker.ready.then((registration) =>
      registration.pushManager.subscribe({ applicationServerKey: new Uint8Array([4]) }),
    );
  });
  api.state.removedElsewhere = true;
  await page.goto("/");
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __push: { unsubscribed: number } }).__push.unsubscribed))
    .toBeGreaterThanOrEqual(1);
  expect(await page.evaluate(() => localStorage.getItem("batmail:push-device-id"))).toBeNull();
  expect(await page.evaluate(() => (window as unknown as { __push: { subscription: unknown } }).__push.subscription)).toBeNull();
});

test("the account menu leads to this device's notifications", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-macos" && testInfo.project.name !== "phone-android", "One per size is enough");
  await page.goto("/");
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Devices and notifications" }).click();
  await expect(page).toHaveURL(/\/admin\/settings#devices$/);
  await expect(page.getByRole("region", { name: "Devices and notifications" })).toBeVisible();
});
